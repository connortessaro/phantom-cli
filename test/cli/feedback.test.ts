import { describe, it, expect, afterEach } from 'vitest';
import { PassThrough } from 'node:stream';
import { Cancelled } from '../../src/core/pick.mts';
import { terminalQuestions } from '../../src/cli/feedback.mts';
import { VERSION } from '../../src/core/version.mts';
import { BASE, calls, json, phantom, stubFetch } from '../helpers/fetch.ts';
import { cleanDirs, cli, tenv } from '../helpers/env.ts';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  cleanDirs();
});

const acceptFeedback = () => phantom({ 'POST /feedback': { sent: true } });

const sentBodies = (fetchMock: ReturnType<typeof stubFetch>) => calls(fetchMock).filter((c) => c.url === `${BASE}/feedback`).map((c) => c.body);

function answers(...replies: string[]) {
  const asked: string[] = [];
  const ask = async (question: string) => {
    asked.push(question);
    if (!replies.length) throw new Error(`no answer left for: ${question}`);
    return replies.shift()!;
  };
  return { ask, asked };
}

describe('phantom feedback in a script', () => {
  it('sends the type and message with no key and prints what it sent', async () => {
    const fetchMock = acceptFeedback();
    const r = await cli(['feedback', '--type', 'feature', '--message', 'Add a dark theme', '--yes'], tenv({ PHANTOM_API_KEY: 'sk-phantom-secret' }));
    expect(r.code).toBe(0);
    expect(sentBodies(fetchMock)).toEqual([{ type: 'feature', message: 'Add a dark theme' }]);
    expect(calls(fetchMock)[0].headers).not.toHaveProperty('Authorization');
    expect(r.json()).toEqual({ sent: true, feedback: { type: 'feature', message: 'Add a dark theme' } });
  });

  it('masks a key pasted into the message', async () => {
    const fetchMock = acceptFeedback();
    const r = await cli(['feedback', '--type', 'bug', '--message', 'It failed with sk-phantom-abc123SECRET456def in the log', '--yes'], tenv());
    expect(r.code).toBe(0);
    const [body] = sentBodies(fetchMock);
    expect(body.message).not.toContain('abc123SECRET456def');
    expect(body.message).toContain('sk-phantom-****');
  });

  it('adds the email, and the version and system only with --include-system', async () => {
    const fetchMock = acceptFeedback();
    await cli(['feedback', '--type', 'general', '--message', 'Nice', '--email', ' you@example.com ', '--include-system', '--yes'], tenv());
    await cli(['feedback', '--type', 'general', '--message', 'Nice', '--yes'], tenv());
    expect(sentBodies(fetchMock)).toEqual([
      { type: 'general', message: 'Nice', email: 'you@example.com', version: VERSION, os: `${process.platform}-${process.arch}` },
      { type: 'general', message: 'Nice' },
    ]);
  });

  it('phantom bug sends a bug report', async () => {
    const fetchMock = acceptFeedback();
    const r = await cli(['bug', '--message', 'Crash on start', '--yes'], tenv());
    expect(r.code).toBe(0);
    expect(sentBodies(fetchMock)).toEqual([{ type: 'bug', message: 'Crash on start' }]);
  });

  it('refuses without a terminal and without --yes, and sends nothing', async () => {
    const fetchMock = acceptFeedback();
    const r = await cli(['feedback', '--type', 'bug', '--message', 'x'], tenv());
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('feedback_usage');
    expect(r.error().message).toContain('--yes');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['no --type', ['feedback', '--message', 'x', '--yes']],
    ['no --message', ['feedback', '--type', 'bug', '--yes']],
    ['an unknown type', ['feedback', '--type', 'praise', '--message', 'x', '--yes']],
    ['an empty message', ['feedback', '--type', 'bug', '--message', '   ', '--yes']],
    ['a message over 4000 characters', ['feedback', '--type', 'bug', '--message', 'x'.repeat(4001), '--yes']],
    ['a bad email', ['feedback', '--type', 'bug', '--message', 'x', '--email', 'nobody', '--yes']],
    ['--message with no value', ['feedback', '--type', 'bug', '--yes', '--message']],
    ['a value after --yes', ['feedback', '--type', 'bug', '--message', 'x', '--yes=no']],
    ['a value after --include-system', ['feedback', '--type', 'bug', '--message', 'x', '--include-system=no', '--yes']],
  ])('refuses %s and sends nothing', async (_, argv) => {
    const fetchMock = acceptFeedback();
    const r = await cli(argv, tenv());
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('feedback_usage');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses --type on phantom bug', async () => {
    const r = await cli(['bug', '--type', 'feature', '--message', 'x', '--yes'], tenv());
    expect(r.error().code).toBe('unknown_flag');
  });

  it("passes on the server's refusal", async () => {
    phantom({ 'POST /feedback': () => json({ error: { message: 'Feedback is not set up on this server.', type: 'api_error', code: 'feedback_unavailable' } }, 503) });
    const r = await cli(['feedback', '--type', 'bug', '--message', 'x', '--yes'], tenv());
    expect(r.code).toBe(1);
    expect(r.error()).toMatchObject({ code: 'feedback_unavailable', status: 503 });
  });
});

describe('phantom feedback at a terminal', () => {
  it('asks each question, shows everything before sending, and sends on yes', async () => {
    const fetchMock = acceptFeedback();
    const { ask, asked } = answers('Please add\nOpenCode themes', 'you@example.com', 'y', 'yes');
    const r = await cli(['feedback'], tenv(), { isTTY: true, keys: ['down', 'return'], ask });
    expect(r.code).toBe(0);
    expect(asked).toHaveLength(4);
    expect(sentBodies(fetchMock)).toEqual([
      { type: 'feature', message: 'Please add\nOpenCode themes', email: 'you@example.com', version: VERSION, os: `${process.platform}-${process.arch}` },
    ]);
    const previewAt = r.err.indexOf('OpenCode themes');
    expect(previewAt).toBeGreaterThan(-1);
    expect(r.err.indexOf('you@example.com')).toBeGreaterThan(-1);
    expect(r.err.indexOf(`${process.platform}-${process.arch}`)).toBeGreaterThan(-1);
  });

  it('sends nothing when the answer to the last question is no, or empty', async () => {
    const fetchMock = acceptFeedback();
    for (const last of ['n', '']) {
      const { ask } = answers('A message', '', '', last);
      const r = await cli(['feedback'], tenv(), { isTTY: true, keys: ['return'], ask });
      expect(r.code).toBe(0);
      expect(r.err).toContain('Nothing was sent.');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('leaves out the version and system unless the person says yes', async () => {
    const fetchMock = acceptFeedback();
    const { ask } = answers('A message', '', 'N', 'y');
    await cli(['feedback'], tenv(), { isTTY: true, keys: ['return'], ask });
    expect(sentBodies(fetchMock)).toEqual([{ type: 'bug', message: 'A message' }]);
  });

  it('asks again after an empty message or a bad email', async () => {
    const fetchMock = acceptFeedback();
    const { ask, asked } = answers('   ', 'Second try', 'not-an-email', 'me@example.com', 'n', 'y');
    const r = await cli(['feedback'], tenv(), { isTTY: true, keys: ['return'], ask });
    expect(r.code).toBe(0);
    expect(asked).toHaveLength(6);
    expect(sentBodies(fetchMock)).toEqual([{ type: 'bug', message: 'Second try', email: 'me@example.com' }]);
  });

  it('masks a key in the preview as well as in what it sends', async () => {
    const fetchMock = acceptFeedback();
    const { ask } = answers('key sk-ant-api03-REALSECRETvalue123', '', '', 'y');
    const r = await cli(['feedback'], tenv(), { isTTY: true, keys: ['return'], ask });
    expect(r.err).not.toContain('REALSECRETvalue123');
    expect(JSON.stringify(sentBodies(fetchMock))).not.toContain('REALSECRETvalue123');
  });

  it('phantom bug skips the first question', async () => {
    const fetchMock = acceptFeedback();
    const { ask } = answers('Crash', '', '', 'y');
    const r = await cli(['bug'], tenv(), { isTTY: true, keys: [], ask });
    expect(r.code).toBe(0);
    expect(sentBodies(fetchMock)).toEqual([{ type: 'bug', message: 'Crash' }]);
  });

  it('asks only for what the flags leave out, and --yes asks nothing', async () => {
    const fetchMock = acceptFeedback();
    const { ask, asked } = answers('y');
    await cli(['feedback', '--type', 'general', '--message', 'Flag message', '--email', 'a@b.co', '--include-system'], tenv(), { isTTY: true, keys: [], ask });
    expect(asked).toHaveLength(1);
    const quiet = answers();
    await cli(['feedback', '--type', 'general', '--message', 'Quiet', '--yes'], tenv(), { isTTY: true, keys: [], ask: quiet.ask });
    expect(quiet.asked).toHaveLength(0);
    expect(sentBodies(fetchMock).map((b) => b.message)).toEqual(['Flag message', 'Quiet']);
  });

  it('sends nothing on Esc at the first question, and stops with 130 on Ctrl+C', async () => {
    const fetchMock = acceptFeedback();
    const r = await cli(['feedback'], tenv(), { isTTY: true, keys: ['escape'], ask: answers().ask });
    expect(r.code).toBe(0);
    expect(r.err).toContain('Nothing was sent.');
    const stopped = await cli(['feedback'], tenv(), { isTTY: true, keys: ['ctrl-c'], ask: answers().ask });
    expect(stopped.code).toBe(130);
    expect(r.err).toContain('Nothing was sent.');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('terminalQuestions', () => {
  function terminal() {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    return { input, questions: terminalQuestions(input, output) };
  }

  it('reads a message until an empty line, keeping the blank lines inside a paste', async () => {
    const { input, questions } = terminal();
    const message = questions.lines('Message: ');
    input.write('Error:\n\n  at main\n');
    await new Promise((resolve) => setImmediate(resolve));
    input.write('\n');
    expect(await message).toBe('Error:\n\n  at main');
    questions.close();
  });

  it('drops what was typed before a one-line question appeared', async () => {
    const { input, questions } = terminal();
    const first = questions.lines('Message: ');
    input.write('one\n\nleft over\n');
    await new Promise((resolve) => setImmediate(resolve));
    input.write('\n');
    expect(await first).toBe('one\n\nleft over');
    input.write('stray\n');
    await new Promise((resolve) => setImmediate(resolve));
    const second = questions.line('Email: ');
    input.write('me@example.com\n');
    expect(await second).toBe('me@example.com');
    questions.close();
  });

  it('stops with Cancelled on Ctrl+C or when the input ends', async () => {
    const pressed = terminal();
    const waiting = pressed.questions.line('Email: ');
    pressed.input.write('\x03');
    await expect(waiting).rejects.toBeInstanceOf(Cancelled);
    await expect(pressed.questions.line('Again: ')).rejects.toBeInstanceOf(Cancelled);
    pressed.questions.close();

    const ended = terminal();
    const pending = ended.questions.line('Email: ');
    ended.input.end();
    await expect(pending).rejects.toBeInstanceOf(Cancelled);
  });
});
