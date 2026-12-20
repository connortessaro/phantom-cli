import { describe, it, expect, afterEach, vi } from 'vitest';
import { CliError } from '../../src/core/errors.mts';
import { cleanDirs } from '../helpers/env.ts';
import { calls, json, stubFetch } from '../helpers/fetch.ts';
import { IMAGE_NOTE, askPhantomForTier, phantomPicker, conversationId, signalsOf, withTaskImagesAsNotes, type AskForTier, type ServerTier } from '../../src/local/decide.mts';

const user = (content: unknown) => ({ role: 'user', content });
const agent = (content: unknown) => ({ role: 'assistant', content });
const call = (id: string) => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'bash', arguments: '{}' } }] });
const result = (id: string, content: string) => ({ role: 'tool', tool_call_id: id, content });
const toolError = [user('Fix the build'), call('a'), result('a', 'out of memory')];
const RECOVERY = { tier: 'frontier', reason: 'router:recovery' };
const AUTO = { tier: 'standard', reason: 'router:auto' };

type Message = { role?: string; content?: unknown };
type Rule = (messages: Message[], session: string | null, sensitivity: string) => ServerTier;

const recoveryRule: Rule = (messages) => {
  const failed = messages.some((m) => m.role === 'tool' && /error|out of memory/.test(String(m.content)));
  return failed ? { tier: 'frontier', reason: 'router:recovery' } : { tier: 'standard', reason: 'router:auto' };
};

function fakeServer(rule: Rule = recoveryRule) {
  const asked: { messages: unknown[]; session: string | null; sensitivity: string }[] = [];
  const ask: AskForTier = async (messages, session, sensitivity) => {
    asked.push({ messages, session, sensitivity });
    return rule(messages as Message[], session, sensitivity);
  };
  return Object.assign(ask, { asked });
}

type ImageReaders = { standard: boolean | 'unknown'; frontier: boolean | 'unknown' };

function picker(askForTier: AskForTier, settings: { sensitivity?: 'balanced' | 'conservative' | 'strict'; maxMoveUpTokens?: number; imageReaders?: () => Promise<ImageReaders> } = {}) {
  const warnings: string[] = [];
  const pick = phantomPicker({ askForTier, warn: (line) => warnings.push(line), ...settings });
  return { pick, warnings };
}

const none = new Headers();

const KEY = { get: async () => 'sk-phantom-test', refused: () => {} };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  cleanDirs();
});

describe("local/decide: phantom asks PHANTOM's server for the tier", () => {
  const SERVER = 'https://phantom.test/v1';

  it('rechecks routing before posting history when the routing key was still loading', async () => {
    const key = Promise.withResolvers<string>();
    let paused = false;
    const fetch = stubFetch(() => json(AUTO));
    const { pick, warnings } = picker(askPhantomForTier({ ...KEY, get: () => key.promise }, SERVER, () => paused ? 'Paused' : null));
    const result = pick(none, [user('Pick a tier')]);
    paused = true;
    key.resolve('sk-phantom-fixture');
    await expect(result).rejects.toMatchObject({ code: 'routing_blocked' });
    expect(fetch).not.toHaveBeenCalled();
    paused = false;
    expect(await pick(none, [user('Pick a tier')])).toEqual(AUTO);
    expect(warnings).toEqual([]);
  });

  it("sends the messages, the agent's session and the sensitivity, on the PHANTOM key, and uses the tier and reason that come back", async () => {
    const fetched = stubFetch(() => json({ tier: 'frontier', reason: 'router:dimensions' }));
    const { pick, warnings } = picker(askPhantomForTier(KEY, SERVER), { sensitivity: 'strict' });
    const messages = [user('Fix the build'), call('a'), result('a', 'error: build failed')];
    expect(await pick(new Headers({ 'x-claude-code-session-id': 'session-7' }), messages)).toEqual({ tier: 'frontier', reason: 'router:dimensions' });
    expect(calls(fetched)).toEqual([
      {
        url: `${SERVER}/tier`,
        method: 'POST',
        headers: { Authorization: 'Bearer sk-phantom-test', 'Content-Type': 'application/json', 'x-phantom-held-requests': '0', 'x-phantom-session': 'session-7' },
        body: { messages, sensitivity: 'strict' },
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it('sends no session header when the agent names no session', async () => {
    const fetched = stubFetch(() => json({ tier: 'standard', reason: 'router:fall_open' }));
    const { pick } = picker(askPhantomForTier(KEY, SERVER));
    expect(await pick(none, [user('hi')])).toEqual({ tier: 'standard', reason: 'router:fall_open' });
    expect(calls(fetched)[0].headers).not.toHaveProperty('x-phantom-session');
    expect(calls(fetched)[0].body).toEqual({ messages: [user('hi')], sensitivity: 'balanced' });
  });

  it("a helper agent's side job stays on Standard and never asks the server, even when its text says a fix failed", async () => {
    const fetched = stubFetch(() => json({ tier: 'frontier', reason: 'said-failed' }));
    const { pick } = picker(askPhantomForTier(KEY, SERVER));
    const helper = new Headers({ 'x-claude-code-agent-id': 'explore-1' });
    expect(await pick(helper, [user('Fix it'), agent('ok'), user('still broken')])).toEqual({ tier: 'standard', reason: 'helper' });
    expect(await pick(new Headers({ 'x-openai-subagent': 'review' }), toolError)).toEqual({ tier: 'standard', reason: 'helper' });
    expect(fetched).not.toHaveBeenCalled();
  });

  it('waits 5 seconds at most: a server that does not answer in time means Standard, and the next request does not wait again', async () => {
    vi.useFakeTimers();
    try {
      const fetched = stubFetch((_url, init) => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason))));
      const { pick, warnings } = picker(askPhantomForTier(KEY, SERVER));
      const first = pick(none, [user('hi')]);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(warnings).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      const timedOut = { cause: 'timed-out', sentence: 'PHANTOM did not answer POST /tier within 5 seconds. Check your connection and try again.' };
      expect(await first).toEqual({ tier: 'standard', reason: 'router:unavailable', noTier: timedOut });
      expect(await pick(none, [user('again')])).toEqual({ tier: 'standard', reason: 'router:unavailable', noTier: timedOut });
      expect(fetched).toHaveBeenCalledTimes(1);
      expect(warnings).toEqual([`phantom could not get a tier from PHANTOM, so each task kept the tier it had, or used Standard. ${timedOut.sentence}`]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['offline', () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })), 'unreachable', /could not find phantom\.test\. Check that you are online/, /key/i],
    ['a key PHANTOM refuses', () => json({ error: 'invalid_key' }, 401), 'key-refused', /PHANTOM refused this computer's PHANTOM key \(HTTP 401\), so phantom makes a new one on the next try\./, /online|network|connection/i],
    ['a key PHANTOM forbids', () => json({ error: { code: 'forbidden', message: 'no' } }, 403), 'key-refused', /refused this computer's PHANTOM key \(HTTP 403\)/, /online|network|connection/i],
    ['a server error', () => new Response('<html>down</html>', { status: 503 }), 'server-error', /not answering right now \(HTTP 503\)/, /key/i],
    ['too many requests', () => new Response('Too Many Requests', { status: 429, headers: { 'content-type': 'text/plain' } }), 'rate-limited', /too many requests from this network \(HTTP 429\)/, /PHANTOM_BASE_URL|key/i],
    ['a request too large', () => new Response('Request Entity Too Large', { status: 413 }), 'request-too-large', /too large \(HTTP 413\)/, /PHANTOM_BASE_URL|key/i],
    ['an answer with no tier', () => json({ tier: 'medium', reason: 'router:dimensions' }), 'bad-answer', /answered without a tier/, /key/i],
  ])('%s: Standard, the cause in plain words, one warning, and no second call while it waits', async (_name, answer, cause, words, notWords) => {
    const fetched = stubFetch(answer);
    const { pick, warnings } = picker(askPhantomForTier(KEY, SERVER));
    const first = await pick(none, [user('hi')]);
    expect(first).toEqual({ tier: 'standard', reason: 'router:unavailable', noTier: { cause, sentence: expect.stringMatching(words) } });
    expect(first.noTier?.sentence).not.toMatch(notWords);
    expect(await pick(none, [user('again')])).toEqual(first);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(words);
    expect(warnings[0]).not.toContain('sk-phantom-test');
  });

  it("a failure that isn't the server's names only the error's kind, never its message", async () => {
    const ask: AskForTier = async () => {
      throw new RangeError('secret prompt text');
    };
    const { pick, warnings } = picker(ask);
    expect(await pick(none, [user('hi')])).toEqual({ tier: 'standard', reason: 'router:unavailable', noTier: { cause: 'phantom-error', sentence: '(RangeError)' } });
    expect(warnings).toEqual(['phantom could not get a tier from PHANTOM, so each task kept the tier it had, or used Standard. (RangeError)']);
  });

  it('a task that already moved up to Frontier stays there when the tier call fails mid-task; a new task starts on Standard', async () => {
    let down = false;
    const ask: AskForTier = async (messages) => {
      if (down) throw new CliError('phantom could not reach phantom.test. Check that you are online, then try again.', 'network_error');
      return recoveryRule(messages as Message[], null, 'balanced');
    };
    const { pick } = picker(ask);
    expect(await pick(none, toolError)).toEqual(RECOVERY);
    down = true;
    const unreachable = { cause: 'unreachable', sentence: expect.stringMatching(/could not reach/) };
    expect(await pick(none, [...toolError, call('b'), result('b', 'ok')])).toEqual({ tier: 'frontier', reason: 'router:unavailable', noTier: unreachable });
    expect(await pick(none, [...toolError, agent('done'), user('Now add a test')])).toEqual({ tier: 'standard', reason: 'router:unavailable', noTier: unreachable });
  });

  it('after a failure, skips the tier call for 30 seconds, then asks again', async () => {
    vi.useFakeTimers();
    try {
      let answer = () => new Response('<html>down</html>', { status: 503 });
      const fetched = stubFetch(() => answer());
      const { pick } = picker(askPhantomForTier(KEY, SERVER));
      expect((await pick(none, [user('hi')])).reason).toBe('router:unavailable');
      answer = () => json({ tier: 'frontier', reason: 'router:override' });
      await vi.advanceTimersByTimeAsync(29_999);
      expect((await pick(none, [user('during the pause')])).reason).toBe('router:unavailable');
      expect(fetched).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pick(none, [user('after the pause')])).toEqual({ tier: 'frontier', reason: 'router:override' });
      expect(fetched).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a 429 with Retry-After: skips the tier call for as long as it says', async () => {
    vi.useFakeTimers();
    try {
      const fetched = stubFetch(() => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '120' } }));
      const { pick } = picker(askPhantomForTier(KEY, SERVER));
      await pick(none, [user('hi')]);
      await vi.advanceTimersByTimeAsync(119_999);
      await pick(none, [user('still waiting')]);
      expect(fetched).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await pick(none, [user('asks again')]);
      expect(fetched).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gets the key only when it asks for a tier, and forgets a key PHANTOM refuses', async () => {
    stubFetch(() => json({ error: 'invalid_key' }, 401));
    const key = { get: vi.fn(async () => 'sk-phantom-test'), refused: vi.fn() };
    const { pick } = picker(askPhantomForTier(key, SERVER));
    expect(key.get).not.toHaveBeenCalled();
    await pick(none, [user('hi')]);
    expect(key.get).toHaveBeenCalledOnce();
    expect(key.refused).toHaveBeenCalledOnce();
  });

  it('no key, because PHANTOM could not make one: Standard with the reason, and a helper still stays on Standard', async () => {
    const fetched = stubFetch(() => json({ tier: 'frontier', reason: 'router:dimensions' }));
    const unreachable = { get: async () => Promise.reject(new CliError('phantom could not find phantom.test. Check that you are online.', 'network_error')), refused: () => {} };
    const { pick, warnings } = picker(askPhantomForTier(unreachable, SERVER));
    expect(await pick(none, [user('hi')])).toEqual({ tier: 'standard', reason: 'router:unavailable', noTier: { cause: 'unreachable', sentence: 'phantom could not find phantom.test. Check that you are online.' } });
    expect(await pick(new Headers({ 'x-claude-code-agent-id': 'explore-1' }), [user('hi')])).toEqual({ tier: 'standard', reason: 'helper' });
    expect(fetched).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
  });

  describe('a conversation too large for one tier request (Vercel refuses a body over 4.5 MB)', () => {
    const image = (bytes: number) => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(bytes) } });
    const sentBody = (fetched: ReturnType<typeof stubFetch>, index: number) => String((fetched.mock.calls[index][1] as RequestInit).body);

    it('a conversation under 4 MB goes as it came, images and all', async () => {
      const fetched = stubFetch(() => json({ tier: 'standard', reason: 'router:fall_open' }));
      const messages = [user([{ type: 'text', text: 'see' }, image(1_000_000)]), call('a'), result('a', 'ok')];
      await picker(askPhantomForTier(KEY, SERVER)).pick(none, messages);
      expect(JSON.parse(sentBody(fetched, 0)).messages).toEqual(messages);
    });

    it("over 4 MB: drops images' bytes first, keeping a part of the same type where each was", async () => {
      const fetched = stubFetch(() => json({ tier: 'standard', reason: 'router:fall_open' }));
      const messages = [user('x'.repeat(1_500_000)), agent('ok'), user([{ type: 'text', text: 'see' }, image(3_000_000)]), call('a'), { role: 'tool', tool_call_id: 'a', content: [{ type: 'text', text: 'shot' }, image(500)] }];
      await picker(askPhantomForTier(KEY, SERVER)).pick(none, messages);
      const body = sentBody(fetched, 0);
      expect(Buffer.byteLength(body)).toBeLessThan(4_000_000);
      expect(JSON.parse(body).messages).toEqual([
        messages[0],
        messages[1],
        user([{ type: 'text', text: 'see' }, { type: 'image_url' }]),
        messages[3],
        { role: 'tool', tool_call_id: 'a', content: [{ type: 'text', text: 'shot' }, { type: 'image_url' }] },
      ]);
    });

    it('still over 4 MB without images: drops the oldest messages, keeping the newest ones the router decides on', async () => {
      const fetched = stubFetch(() => json({ tier: 'frontier', reason: 'router:override' }));
      const messages = [user('x'.repeat(2_500_000)), agent('y'.repeat(1_000_000)), user('z'.repeat(1_000_000)), call('a'), result('a', 'fatal: out of memory')];
      const { pick, warnings } = picker(askPhantomForTier(KEY, SERVER));
      expect(await pick(none, messages)).toEqual({ tier: 'frontier', reason: 'router:override' });
      const body = sentBody(fetched, 0);
      expect(Buffer.byteLength(body)).toBeLessThan(4_000_000);
      expect(JSON.parse(body).messages).toEqual(messages.slice(1));
      expect(warnings).toEqual([]);
    });
  });

  it('asks with the sensitivity setting, balanced unless set', async () => {
    const echo = (): Rule => (_messages, _session, sensitivity) => ({ tier: 'standard', reason: `router:${sensitivity}` });
    expect((await picker(fakeServer(echo())).pick(none, [user('hi')])).reason).toBe('router:balanced');
    expect((await picker(fakeServer(echo()), { sensitivity: 'strict' }).pick(none, [user('hi')])).reason).toBe('router:strict');
  });

  it('asks with an empty list when the messages are not a list', async () => {
    const server = fakeServer();
    await picker(server).pick(none, 'not a list');
    expect(server.asked[0].messages).toEqual([]);
  });
});

describe('local/decide: the move-up limit, on top of the tier the server picked', () => {
  it('a large conversation stays on Standard when the router alone would move it up, but failure words still move it', async () => {
    const saidFailed: Rule = (messages) => (JSON.stringify(messages).includes('still broken') ? { tier: 'frontier', reason: 'said-failed' } : recoveryRule(messages, null, 'balanced'));
    const { pick } = picker(fakeServer(saidFailed));
    const big = 'x'.repeat(160_000 + 100);
    expect(await pick(none, [user(big), call('a'), result('a', 'error: build failed')])).toEqual({ tier: 'standard', reason: 'too-large' });
    expect(await pick(none, [user(big), agent('done'), user('still broken')])).toEqual({ tier: 'frontier', reason: 'said-failed' });
  });

  it('the size rule starts above 40,000 tokens: exactly 40,000 still moves up', async () => {
    const { pick } = picker(fakeServer());
    const ofLength = (chars: number) => {
      const shape = (text: string) => [user(text), call('a'), result('a', 'error: build failed')];
      return shape('x'.repeat(chars - JSON.stringify(shape('')).length));
    };
    expect(await pick(none, ofLength(160_000))).toEqual(RECOVERY);
    expect(await pick(none, ofLength(160_001))).toEqual({ tier: 'standard', reason: 'too-large' });
  });

  it("the size rule doesn't count the agent's own instructions: a short task under a 50,000-token system prompt still moves up", async () => {
    const { pick } = picker(fakeServer());
    const instructions = 'x'.repeat(200_000);
    for (const role of ['system', 'developer']) {
      const shortTask = [{ role, content: instructions }, user(`Fix the build (${role})`), call('a'), result('a', 'error: build failed')];
      expect(await pick(none, shortTask)).toEqual(RECOVERY);
    }
    const longTask = [{ role: 'system', content: 'short' }, user('y'.repeat(160_100)), call('a'), result('a', 'error: build failed')];
    expect(await pick(none, longTask)).toEqual({ tier: 'standard', reason: 'too-large' });
  });

  it("the router's override moves a large conversation up anyway", async () => {
    const { pick } = picker(fakeServer(() => ({ tier: 'frontier', reason: 'router:override' })));
    expect(await pick(none, [user('x'.repeat(400_000))])).toEqual({ tier: 'frontier', reason: 'router:override' });
  });

  it('remembers the last 1,000 tasks: an older one forgets it was on Frontier', async () => {
    const { pick } = picker(fakeServer());
    const onFrontier = (task: string) => [user(task), call('a'), result('a', 'error: failed')];
    const grown = (task: string) => [...onFrontier(task), call('b'), result('b', 'error: ' + 'y'.repeat(200_000))];
    await pick(none, onFrontier('task A'));
    for (let n = 0; n < 999; n++) await pick(none, [user(`other task ${n}`)]);
    expect(await pick(none, grown('task A'))).toEqual(RECOVERY);

    await pick(none, onFrontier('task B'));
    for (let n = 0; n < 1_000; n++) await pick(none, [user(`another task ${n}`)]);
    expect(await pick(none, grown('task B'))).toEqual({ tier: 'standard', reason: 'too-large' });
  });

  it('forgets the task used longest ago, not the one started first', async () => {
    const { pick } = picker(fakeServer());
    const onFrontier = (task: string) => [user(task), call('a'), result('a', 'error: failed')];
    const grown = (task: string) => [...onFrontier(task), call('b'), result('b', 'error: ' + 'y'.repeat(200_000))];
    await pick(none, onFrontier('task A'));
    for (let n = 0; n < 500; n++) await pick(none, [user(`other task ${n}`)]);
    await pick(none, onFrontier('task A'));
    for (let n = 0; n < 600; n++) await pick(none, [user(`more task ${n}`)]);
    expect(await pick(none, grown('task A'))).toEqual(RECOVERY);
  });

  it('a task already on Frontier stays there as it grows', async () => {
    const { pick } = picker(fakeServer());
    const history = [user('Fix the build'), call('a'), result('a', 'error: failed')];
    expect((await pick(none, history)).tier).toBe('frontier');
    const grown = [...history, call('b'), result('b', 'error: ' + 'y'.repeat(160_000))];
    expect(await pick(none, grown)).toEqual(RECOVERY);
  });

  it('a lower move-up limit holds a smaller conversation on Standard', async () => {
    const history = [user('x'.repeat(4_000)), call('a'), result('a', 'error: failed')];
    expect((await picker(fakeServer()).pick(none, history)).tier).toBe('frontier');
    expect(await picker(fakeServer(), { maxMoveUpTokens: 500 }).pick(none, history)).toEqual({ tier: 'standard', reason: 'too-large' });
  });
});

describe('local/decide: a request with a new image goes to a tier whose model reads images', () => {
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };
  const withImage = [user([{ type: 'text', text: 'What is wrong here?' }, image])];
  const imageInOldTurn = [user([{ type: 'text', text: 'Look' }, image]), agent('A red square.'), user('Thanks, now add a test')];
  const readers = (standard: boolean | 'unknown', frontier: boolean | 'unknown') => async () => ({ standard, frontier });

  it("Standard's model can't read images and Frontier's can: Frontier, reason image", async () => {
    const { pick } = picker(fakeServer(), { imageReaders: readers(false, true) });
    expect(await pick(none, withImage)).toEqual({ tier: 'frontier', reason: 'image' });
  });

  it("Frontier's model can't read images and Standard's can: a move up with an image stays on Standard", async () => {
    const { pick } = picker(fakeServer(), { imageReaders: readers(true, false) });
    const failedWithImage = [...toolError, user([{ type: 'text', text: 'Here is the screen' }, image])];
    expect(await pick(none, failedWithImage)).toEqual({ tier: 'standard', reason: 'image' });
  });

  it('a tier whose model reads images keeps its pick, and an unknown model counts as able to read', async () => {
    const both = picker(fakeServer(), { imageReaders: readers(true, true) });
    expect(await both.pick(none, withImage)).toEqual(AUTO);
    const unknownFrontier = picker(fakeServer(), { imageReaders: readers(false, 'unknown') });
    expect(await unknownFrontier.pick(none, withImage)).toEqual({ tier: 'frontier', reason: 'image' });
    const unknownStandard = picker(fakeServer(), { imageReaders: readers('unknown', true) });
    expect(await unknownStandard.pick(none, withImage)).toEqual(AUTO);
  });

  it("neither tier's model reads images: the server's pick stays", async () => {
    const { pick } = picker(fakeServer(), { imageReaders: readers(false, false) });
    expect(await pick(none, withImage)).toEqual(AUTO);
  });

  it("the image counts for every step of the task it came with, until the person's next typed message", async () => {
    const { pick } = picker(fakeServer(), { imageReaders: readers(false, true) });
    const laterStep = [user([{ type: 'text', text: 'Build this' }, image]), call('a'), result('a', 'wrote page.tsx')];
    expect(await pick(none, laterStep)).toEqual({ tier: 'frontier', reason: 'image' });
    const nextTask = [...laterStep, agent('Built it.'), user('Now add a test')];
    expect(await pick(none, nextTask)).toEqual(AUTO);
  });

  it("pi's message for an image a tool read (a user message after the tool results) belongs to the task, not a new one", async () => {
    const { pick } = picker(fakeServer(), { imageReaders: readers(false, true) });
    const piToolImage = [user('Check shot.png'), call('a'), result('a', '(see attached image)'), user([{ type: 'text', text: 'Attached image(s) from tool result:' }, image])];
    expect(await pick(none, piToolImage)).toEqual({ tier: 'frontier', reason: 'image' });
  });

  it("only the current task's image counts: one in an earlier task changes nothing, and models are not asked about", async () => {
    const imageReaders = vi.fn(readers(false, true));
    const { pick } = picker(fakeServer(), { imageReaders });
    expect(await pick(none, imageInOldTurn)).toEqual(AUTO);
    expect(imageReaders).not.toHaveBeenCalled();
  });

  it("an image in a tool result counts, and a helper agent's request with an image moves too", async () => {
    const { pick } = picker(fakeServer(), { imageReaders: readers(false, true) });
    const screenshot = [user('Read shot.png'), call('a'), { role: 'tool', tool_call_id: 'a', content: [{ type: 'text', text: 'shot.png' }, image] }];
    expect(await pick(none, screenshot)).toEqual({ tier: 'frontier', reason: 'image' });
    expect(await pick(new Headers({ 'x-claude-code-agent-id': 'explore-1' }), withImage)).toEqual({ tier: 'frontier', reason: 'image' });
  });

  it("for a model that can't read images, each image of the current task becomes a note telling it to say so and help from the text; older tasks' images stay", () => {
    const old = { type: 'image_url', image_url: { url: 'data:image/png;base64,OLD' } };
    const messages = [
      user([{ type: 'text', text: 'Look' }, old]),
      agent('A red square.'),
      user([{ type: 'text', text: 'Why is it broken?' }, image]),
      call('a'),
      { role: 'tool', tool_call_id: 'a', content: [{ type: 'text', text: 'shot.png' }, image] },
      user([{ type: 'text', text: 'Attached image(s) from tool result:' }, image]),
    ];
    const note = { type: 'text', text: IMAGE_NOTE };
    expect(withTaskImagesAsNotes(messages)).toEqual([
      messages[0],
      messages[1],
      user([{ type: 'text', text: 'Why is it broken?' }, note]),
      messages[3],
      { role: 'tool', tool_call_id: 'a', content: [{ type: 'text', text: 'shot.png' }, note] },
      user([{ type: 'text', text: 'Attached image(s) from tool result:' }, note]),
    ]);
    expect(IMAGE_NOTE).toMatch(/couldn't look at the image because .* models don't have vision/);
  });

  it('moves up at any size: the 40,000-token rule does not hold an image on a model that drops it', async () => {
    const { pick } = picker(fakeServer(), { imageReaders: readers(false, true), maxMoveUpTokens: 10 });
    expect(await pick(none, withImage)).toEqual({ tier: 'frontier', reason: 'image' });
  });
});

describe('local/decide: the signals saved with each request', () => {
  it('counts messages, user turns, tool calls, tool errors in the last turn, images and estimated tokens, and keeps no text', () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };
    const messages = [
      { role: 'system', content: 'be brief' },
      user([{ type: 'text', text: 'see the screenshot' }, image]),
      call('a'),
      result('a', 'error: old failure'),
      user('PLANTED-TEXT try again'),
      { role: 'assistant', content: null, tool_calls: [call('b').tool_calls[0], call('c').tool_calls[0]] },
      result('b', 'Error: ENOENT'),
      result('c', 'a.txt'),
    ];
    const signals = signalsOf(messages);
    expect(signals).toEqual({ messages: 8, user_turns: 2, tool_calls: 3, tool_errors_last_turn: 1, images: 1, tool_schemas: 0, tool_schema_bytes: 0, tokens_est: expect.any(Number) });
    expect(signals.tokens_est).toBeGreaterThan(1_600);
    expect(JSON.stringify(signals)).not.toContain('PLANTED');
  });

  it("counts the tool schemas a request carries and adds them to its estimated tokens, keeping none of their text", () => {
    const tools = Array.from({ length: 650 }, (_, index) => ({ type: 'function', function: { name: `PLANTED_tool_${index}`, description: 'd'.repeat(1_800), parameters: { type: 'object', properties: {} } } }));
    const toolBytes = Buffer.byteLength(JSON.stringify(tools));
    const messages = [{ role: 'system', content: 'be brief' }, user('ok')];
    const withoutTools = signalsOf(messages);
    const withTools = signalsOf(messages, tools);
    expect(withTools.tool_schemas).toBe(650);
    expect(withTools.tool_schema_bytes).toBe(toolBytes);
    expect(withTools.tokens_est).toBe(withoutTools.tokens_est + Math.ceil(toolBytes / 4));
    expect(withTools.tokens_est).toBeGreaterThan(300_000);
    expect(JSON.stringify(withTools)).not.toContain('PLANTED');
  });

  it('a tool error before the latest assistant message is not in the last turn', () => {
    expect(signalsOf([user('go'), call('a'), result('a', 'exit code 2'), agent('fixed it')]).tool_errors_last_turn).toBe(0);
    expect(signalsOf([user('go'), call('a'), result('a', 'Command failed: exit code 2')]).tool_errors_last_turn).toBe(1);
  });

  it('a tool result that names errors or exceptions in the plural counts too', () => {
    expect(signalsOf([user('go'), call('a'), result('a', 'Found 3 errors in 2 files.'), result('b', '2 exceptions raised')]).tool_errors_last_turn).toBe(2);
    expect(signalsOf([user('go'), call('a'), result('a', 'errorless run, all good')]).tool_errors_last_turn).toBe(0);
  });

  it('counts nothing in messages that are not a list', () => {
    expect(signalsOf('not a list', 'not a list')).toEqual({ messages: 0, user_turns: 0, tool_calls: 0, tool_errors_last_turn: 0, images: 0, tool_schemas: 0, tool_schema_bytes: 0, tokens_est: expect.any(Number) });
  });
});

describe('local/decide: conversation ids', () => {
  const system = { role: 'system', content: 's' };
  const id = (messages: unknown, headers = none) => conversationId(headers, messages);

  it('stay the same through tool results, and change with a new user message or another system prompt', () => {
    const first = id([system, user('a')]);
    expect(first).toMatch(/^c:[0-9a-f]{64}$/);
    expect(id([system, user('a'), call('x'), result('x', 'ok')])).toBe(first);
    expect(id([system, user('a'), agent('b'), user('c')])).not.toBe(first);
    expect(id([{ role: 'system', content: 'other' }, user('a')])).not.toBe(first);
    expect(id([agent('no user')])).toBeNull();
    expect(id('not a list')).toBeNull();
  });

  it("follow the agent's session when it names one", () => {
    const session = new Headers({ 'x-phantom-session': 'session-1' });
    expect(id([user('a')], session)).not.toBe(id([user('a')]));
    expect(id([{ role: 'system', content: 'other' }, user('a')], session)).toBe(id([system, user('a')], session));
  });

  it("follow OpenCode's session, which its subagents send too, unless the caller names its own", () => {
    const opencode = new Headers({ 'x-opencode-session': 'ses_1' });
    expect(id([{ role: 'system', content: 'explore agent' }, user('a')], opencode)).toBe(id([system, user('a')], opencode));
    expect(id([user('a')], opencode)).not.toBe(id([user('a')]));
    expect(id([user('a')], opencode)).not.toBe(id([user('a')], new Headers({ 'x-opencode-session': 'ses_2' })));
    const both = new Headers({ 'x-phantom-session': 'session-1', 'x-opencode-session': 'ses_1' });
    expect(id([user('a')], both)).toBe(id([user('a')], new Headers({ 'x-phantom-session': 'session-1' })));
  });

  it('differ in another process', async () => {
    vi.resetModules();
    const other = await import('../../src/local/decide.mts');
    expect(other.conversationId(none, [system, user('a')])).not.toBe(id([system, user('a')]));
  });
});

describe('local/decide: the size estimate behind the move-up limit', () => {
  it('counts an image as 1,600 tokens whatever its bytes, in a message or in a tool result', async () => {
    const { pick } = picker(fakeServer());
    const image = (bytes: number) => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(bytes) } });
    const failedAfter = (content: unknown) => [user(content), call('a'), result('a', 'error: failed')];
    expect(await pick(none, failedAfter([image(400_000)]))).toEqual(RECOVERY);
    const screenshot = { type: 'tool_result', content: [{ type: 'image', source: { data: 'B'.repeat(400_000) } }] };
    expect(await pick(none, failedAfter([{ type: 'text', text: 'see' }, screenshot]))).toEqual(RECOVERY);
    expect(await pick(none, failedAfter([{ type: 'text', text: 'x'.repeat(154_000) }, image(10)]))).toEqual({ tier: 'standard', reason: 'too-large' });
  });

  it('sizes messages that are not a list by their JSON too', async () => {
    const { pick } = picker(fakeServer(() => ({ tier: 'frontier', reason: 'router:auto' })));
    expect(await pick(none, 'short')).toEqual({ tier: 'frontier', reason: 'router:auto' });
    expect(await pick(none, 'x'.repeat(200_000))).toEqual({ tier: 'standard', reason: 'too-large' });
  });
});

it('carries holds across servers, retries the same step and isolates tasks', async () => {
  const sent: number[] = [];
  const pick = phantomPicker({warn:vi.fn(),askForTier:async (messages,session,preset,remaining=0)=>{
    sent.push(remaining);
    return {tier:'frontier',reason:'router:override',heldRequests: remaining ? remaining-1 : 2};
  }});
  for(const step of [toolError,[...toolError,agent('a')],[...toolError,agent('a')],[user('other')],[...toolError,agent('b')]]) await pick(new Headers(),step);
  expect(sent).toEqual([0,2,0,1]);
});

it('reuses a delayed retry without restoring a hold already consumed by later steps', async () => {
  const sent: number[] = [];
  const pick = phantomPicker({
    warn: vi.fn(),
    askForTier: async (_messages, _session, _preset, remaining = 0) => {
      sent.push(remaining);
      if (sent.length === 1) return { tier: 'frontier', reason: 'router:override', heldRequests: 2 };
      return remaining > 0
        ? { tier: 'frontier', reason: 'router:capable_hold', heldRequests: remaining - 1 }
        : { tier: 'standard', reason: 'router:fall_open', heldRequests: 0 };
    },
  });
  const first = [user('Fix the test')];
  const held = [...first, agent('Read settings')];
  const lastHold = [...held, agent('Read the test')];
  await pick(none, first);
  const original = await pick(none, held);
  await pick(none, lastHold);
  expect(await pick(none, held)).toEqual(original);
  expect(await pick(none, [...lastHold, agent('Run the test')])).toMatchObject({ tier: 'standard', heldRequests: 0 });
  expect(sent).toEqual([0, 2, 1, 0]);
});

it('round trips the optional remaining count and ignores invalid responses', async () => {
  const fetched = stubFetch(() => new Response(JSON.stringify(AUTO),{headers:{'x-phantom-held-requests':'2'}}));
  const ask = askPhantomForTier(KEY, 'https://phantom.test/v1');
  expect(await ask(toolError, null, 'balanced',3)).toEqual({...AUTO,heldRequests:2});
  expect(calls(fetched)[0].headers['x-phantom-held-requests']).toBe('3');
  stubFetch(() => new Response(JSON.stringify(AUTO),{headers:{'x-phantom-held-requests':'-1'}}));
  expect(await ask(toolError, null, 'balanced',3)).toEqual(AUTO);
});
