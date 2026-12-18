import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { RUN_TOKEN, recordLine } from '../helpers/record-line.ts';
import path from 'node:path';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startLocalServer, type LocalServer } from '../../src/local/server.mts';
import { parseLocalConfig } from '../../src/local/config.mts';
import { requestLog, requestLogPaths, type RequestLog, type RequestRecord } from '../../src/local/request-log.mts';
import { currentSession } from '../../src/chatgpt/session.mts';
import type { Picker } from '../../src/local/decide.mts';
import type { Env } from '../../src/core/state.mts';
import { tenv, cleanDirs } from '../helpers/env.ts';
import { traceLog, tracesFolder, type TraceLog } from '../../src/local/traces.mts';
import { startFakeOpenAI, routeFetch, signIn, type FakeOpenAI } from '../helpers/fake-openai.ts';
import { endpointsFor } from '../helpers/endpoints.ts';
import { anthropicMessage, responsesResult, sseEvents } from '../helpers/agent-answers.ts';

const realFetch = globalThis.fetch;
const GATEWAY_KEY = 'planted-gateway-placeholder';
const PROMPT = 'PLANTED-PROMPT-TEXT fix the flux capacitor';

type Seen = { path: string; headers: IncomingMessage['headers']; body: string };
type Gateway = { url: string; seen: Seen[]; close(): Promise<void> };

async function startGateway(): Promise<Gateway> {
  const gateway: Gateway = { url: '', seen: [], close: () => new Promise((r) => server.close(() => r())) };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      gateway.seen.push({ path: req.url ?? '', headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'g1', choices: [{ message: { role: 'assistant', content: 'from the gateway' } }], usage: { prompt_tokens: 9, completion_tokens: 2 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  gateway.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return gateway;
}

const config = {
  accounts: { gw: { kind: 'gateway', keyEnv: 'AI_GATEWAY_API_KEY' }, chatgpt: { kind: 'chatgpt-plan' } },
  tiers: {
    standard: { account: 'gw', model: 'deepseek/deepseek-v4.1-flash-1017' },
    frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' },
  },
};

const ev = (type: string, fields: Record<string, unknown> = {}) => ({ type, ...fields });
const usage = { input_tokens: 21, output_tokens: 4, total_tokens: 25 };
const completed = (output: unknown[] = []) => ev('response.completed', { response: { id: 'resp_1', created_at: 1_800_000_000, model: 'gpt-6.1-sol', status: 'completed', output, usage } });
const TEXT_EVENTS = [ev('response.created', { response: { id: 'resp_1', created_at: 1_800_000_000, model: 'gpt-6.1-sol' } }), ev('response.output_text.delta', { output_index: 0, delta: 'Hello ' }), ev('response.output_text.delta', { output_index: 0, delta: 'Connor' }), completed()];
const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'exec', namespace: 'agent', arguments: '{"cmd":"ls"}', status: 'completed' };
const CALL_EVENTS = [
  ev('response.output_item.added', { output_index: 0, item: { ...call, arguments: '', status: 'in_progress' } }),
  ev('response.function_call_arguments.delta', { output_index: 0, delta: '{"cmd":' }),
  ev('response.function_call_arguments.delta', { output_index: 0, delta: '"ls"}' }),
  ev('response.output_item.done', { output_index: 0, item: call }),
  completed([call]),
];
const exec = { type: 'function', function: { name: 'exec', description: 'Runs a command.', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } } };

let fake: FakeOpenAI;
let gateway: Gateway;
let server: LocalServer | undefined;
let env: Env;
let logs: string[];
let warnings: string[];
let requests: RequestLog | undefined;
let sessionReads = 0;

async function start(opts: { signedIn?: boolean; picker?: Picker; trace?: TraceLog['write']; wait?: (ms: number, signal: AbortSignal) => Promise<void> } = {}) {
  if (opts.signedIn !== false) {
    const login = await signIn(env, fake, realFetch);
    expect(login.code).toBe(0);
  }
  const log = requestLog({ env, warn: (line) => warnings.push(line) });
  requests = log;
  const parsed = parseLocalConfig(JSON.stringify(config));
  server = await startLocalServer({
    config: parsed,
    keys: { gw: GATEWAY_KEY },
    endpoints: endpointsFor(parsed, env),
    chatgpt: () => {
      sessionReads++;
      return currentSession(env);
    },
    picker: opts.picker ?? (async () => ({ tier: 'frontier', reason: 'said-failed' })),
    token: RUN_TOKEN,
    warn: (line) => warnings.push(line),
    record: (r) => {
      logs.push(recordLine(r));
      log.write(r);
    },
    trace: opts.trace,
    wait: opts.wait,
  });
}

const chat = (body: object) =>
  realFetch(`${server!.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${RUN_TOKEN}` }, body: JSON.stringify({ model: 'phantom', ...body }) });

const dataOf = (text: string) => text.split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => b.slice(6)).map((d) => (d === '[DONE]' ? d : JSON.parse(d)));

const planRequests = () => fake.seen.filter((s) => s.path === '/v1/responses');

async function saved(): Promise<RequestRecord[]> {
  await requests!.idle();
  const file = requestLogPaths(env).current;
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
}

beforeEach(async () => {
  fake = await startFakeOpenAI();
  gateway = await startGateway();
  env = tenv();
  logs = [];
  warnings = [];
  routeFetch(fake, realFetch, (url, init) => {
    if (url.startsWith('https://ai-gateway.vercel.sh/')) return realFetch(gateway.url + new URL(url).pathname, init);
    throw new Error(`unexpected fetch ${url}`);
  });
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await server?.close();
  server = undefined;
  await requests?.idle();
  await fake.close();
  await gateway.close();
  cleanDirs();
});

describe('local/server on the ChatGPT plan: answers', () => {
  it('a streamed text turn: the plan gets a Responses request on the sign-in token, the agent gets Chat chunks and [DONE]', async () => {
    await start();
    fake.behave.events = TEXT_EVENTS;
    const r = await chat({ stream: true, messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: PROMPT }], temperature: 0.2 });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/text\/event-stream/);
    expect(r.headers.get('x-phantom-local-tier')).toBe('frontier');
    const data = dataOf(await r.text());
    expect(data.at(-1)).toBe('[DONE]');
    const chunks = data.slice(0, -1);
    expect(chunks.map((c) => c.choices[0]?.delta.content ?? '').join('')).toBe('Hello Connor');
    expect(chunks.at(-1).choices[0].finish_reason).toBe('stop');
    expect(chunks.some((c) => c.usage)).toBe(false);

    const [sent] = planRequests();
    expect(sent.headers.authorization).toBe(`Bearer ${fake.issued.access.at(-1)}`);
    expect(sent.json).toEqual({
      model: 'gpt-6.1-sol',
      input: [
        { type: 'message', role: 'developer', content: 'Be brief.' },
        { type: 'message', role: 'user', content: PROMPT },
      ],
      store: false,
      stream: true,
    });
    expect(gateway.seen).toHaveLength(0);
    expect(logs).toEqual([expect.stringMatching(/^\S+ picked=frontier reason=said-failed account=chatgpt model=gpt-6\.1-sol status=200 tokens=21\+4 ms=\d+$/)]);
  });

  it('stream_options.include_usage: the last chunk before [DONE] carries the usage', async () => {
    await start();
    fake.behave.events = TEXT_EVENTS;
    const r = await chat({ stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] });
    const data = dataOf(await r.text());
    expect(data.at(-2)).toMatchObject({ choices: [], usage: { prompt_tokens: 21, completion_tokens: 4, total_tokens: 25 } });
  });

  it('stream:false: one chat.completion as JSON, though the plan streamed it', async () => {
    await start();
    fake.behave.events = TEXT_EVENTS;
    const r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/application\/json/);
    const body = await r.json();
    expect(body).toMatchObject({
      object: 'chat.completion',
      model: 'gpt-6.1-sol',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello Connor' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 21, completion_tokens: 4 },
    });
    expect(planRequests()[0].json!.stream).toBe(true);
    const [line] = await saved();
    expect(line).toMatchObject({ stream: false, account: 'chatgpt', model: 'gpt-6.1-sol', status: 200, outcome: 'ok', tokens: { in: 21, out: 4 } });
  });

  it('a tool call round trip: the call reaches the agent under its own name, and its output goes back to the plan', async () => {
    await start();
    fake.behave.events = CALL_EVENTS;
    const first = await chat({ stream: true, tools: [exec], messages: [{ role: 'user', content: 'list the files' }] });
    const chunks = dataOf(await first.text()).slice(0, -1);
    const parts = chunks.flatMap((c) => c.choices[0]?.delta.tool_calls ?? []);
    expect(parts[0]).toMatchObject({ index: 0, id: 'call_1', type: 'function', function: { name: 'exec' } });
    expect(parts.map((p: { function: { arguments: string } }) => p.function.arguments).join('')).toBe('{"cmd":"ls"}');
    expect(chunks.at(-1).choices[0].finish_reason).toBe('tool_calls');
    expect(planRequests()[0].json!.tools).toEqual([{ type: 'namespace', name: 'agent', description: expect.any(String), tools: [{ type: 'function', name: 'exec', description: 'Runs a command.', parameters: exec.function.parameters }] }]);

    fake.behave.events = TEXT_EVENTS;
    const second = await chat({
      tools: [exec],
      messages: [
        { role: 'user', content: 'list the files' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'exec', arguments: '{"cmd":"ls"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'README.md' },
      ],
    });
    expect((await second.json()).choices[0].message.content).toBe('Hello Connor');
    expect(planRequests()[1].json!.input).toEqual([
      { type: 'message', role: 'user', content: 'list the files' },
      { type: 'function_call', call_id: 'call_1', name: 'exec', namespace: 'agent', arguments: '{"cmd":"ls"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'README.md' },
    ]);
  });
});

describe('local/server on the ChatGPT plan: when the plan says no', () => {
  it("a 429 usage limit keeps the plan's status, code and request id, links the plan's usage page, and only goes to the configured plan", async () => {
    await start();
    const body = { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'PLAN-DIAGNOSTIC-TEXT' } };
    fake.behave.responses = { status: 429, body, requestId: 'req_plan_1' };
    const r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(429);
    expect(r.headers.get('x-request-id')).toBe('req_plan_1');
    const { error } = await r.json();
    expect(error.code).toBe('subscription_sharing_usage_limit_exceeded');
    expect(error.message).toContain('https://chatgpt.com/settings/usage');
    expect(error.message).not.toContain('PLAN-DIAGNOSTIC-TEXT');
    expect(r.headers.get('x-phantom-local-notice')).toContain('https://chatgpt.com/settings/usage');
    expect(planRequests()).toHaveLength(1);
    expect(gateway.seen).toHaveLength(0);
    expect(logs[0]).toMatch(/account=chatgpt model=gpt-6\.1-sol status=429 code=subscription_sharing_usage_limit_exceeded ms=\d+$/);
    const [line] = await saved();
    expect(line).toMatchObject({ v: 2, account: 'chatgpt', model: 'gpt-6.1-sol', status: 429, outcome: 'upstream-error', code: 'subscription_sharing_usage_limit_exceeded' });
    expect(line.because).toBeUndefined();
  });

  it('429 with Retry-After: waits that long, then the plan answers', async () => {
    const waits: number[] = [];
    await start({
      wait: async (ms) => {
        waits.push(ms);
        delete fake.behave.responses;
      },
    });
    fake.behave.responses = { status: 429, body: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } }, retryAfter: '4' };
    const r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(200);
    expect(waits).toEqual([4000]);
    expect(planRequests().map((request) => request.json?.model)).toEqual(['gpt-6.1-sol', 'gpt-6.1-sol']);
    expect(gateway.seen).toHaveLength(0);
    expect((await r.json()).choices[0].message.content).toBe('Hello from the plan');
  });

  it('an error code with control characters reaches the log and the terminal without them', async () => {
    await start();
    fake.behave.responses = { status: 400, body: { error: { code: 'odd\u001b[2J_code\r\nfake line\u0007', message: 'no' } } };
    const r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(400);
    const [line] = await saved();
    expect(line.code).toBe('odd[2J_codefake line');
    expect(logs[0]).toContain(' code=odd[2J_codefake line ');
    expect(logs.join('')).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it('a refused capability reaches the agent with its error code and parameter', async () => {
    await start();
    const error = { code: 'subscription_sharing_unsupported_capability', param: 'tools', message: 'no' };
    fake.behave.responses = { status: 400, body: { error } };
    const r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error });
    expect(gateway.seen).toHaveLength(0);
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'chatgpt', status: 400, outcome: 'upstream-error', code: error.code });
  });

  it("a sign-in the plan does not accept: the request goes to Standard's account once, and the lines say to run phantom settings chatgpt login", async () => {
    await start();
    fake.behave.responses = { status: 401, body: { error: { code: 'subscription_sharing_invalid_user', message: 'no' } } };
    const r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(200);
    expect(gateway.seen).toHaveLength(1);
    const refused = 'Frontier\'s account "chatgpt" refused its key (HTTP 401), so Standard\'s account "gw" answered. Run phantom doctor to see which key is wrong, then phantom settings to set it.';
    expect(warnings).toEqual([expect.stringMatching(/ChatGPT did not accept the sign-in \(401 subscription_sharing_invalid_user\)\. Run phantom settings chatgpt login\./), refused]);
    expect(r.headers.get('x-phantom-local-notice')).toBe(`phantom: ${refused}`);
  });

  it('a plan the account may not use (403 not eligible): the line says signing in again will not fix it, and Standard\'s account answers', async () => {
    await start();
    fake.behave.responses = { status: 403, body: { error: { code: 'subscription_sharing_user_not_eligible', message: 'no' } } };
    const r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(200);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/403 subscription_sharing_user_not_eligible/);
    expect(warnings[0]).toMatch(/Signing in again won't fix this/);
    expect(warnings[0]).not.toMatch(/Run phantom settings chatgpt login/);
    expect(warnings[1]).toMatch(/refused its key \(HTTP 403\), so Standard's account "gw" answered/);
  });

  it('a stream that stops before the plan finishes: the agent sees a broken answer, and the log says stream-failed', async () => {
    await start();
    fake.behave.events = TEXT_EVENTS.slice(0, 2);
    const r = await chat({ stream: true, messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(200);
    await expect(r.text()).rejects.toThrow();
    await vi.waitFor(async () => expect(await saved()).toHaveLength(1));
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'chatgpt', status: 200, outcome: 'stream-failed' });
  });

  it('a failure event inside the stream: broken answer, with the code in the log', async () => {
    await start();
    fake.behave.events = [TEXT_EVENTS[1], ev('response.failed', { response: { id: 'resp_1', status: 'failed', error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'x' } } })];
    await chat({ stream: true, messages: [{ role: 'user', content: 'hi' }] })
      .then((r) => r.text())
      .catch(() => '');
    await vi.waitFor(async () => expect(await saved()).toHaveLength(1));
    expect((await saved())[0]).toMatchObject({ outcome: 'stream-failed', code: 'subscription_sharing_usage_limit_exceeded' });
  });

  it('stream:false and the plan fails partway: a 502 that says so, with the code in the log', async () => {
    await start();
    fake.behave.events = [TEXT_EVENTS[1], ev('response.failed', { response: { id: 'resp_1', status: 'failed', error: { code: 'server_error', message: 'x' } } })];
    const r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(502);
    expect((await r.json()).error).toEqual({
      type: 'upstream_failed',
      message: expect.stringContaining('The ChatGPT plan stopped before it finished the answer (server_error).'),
    });
    expect(gateway.seen).toHaveLength(0);
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'chatgpt', status: 200, outcome: 'stream-failed', code: 'server_error' });
  });

  it('stream:false and the plan hits its usage limit partway: a 429 that links the usage page, with the code in the log', async () => {
    await start();
    fake.behave.events = [TEXT_EVENTS[1], ev('response.failed', { response: { id: 'resp_1', status: 'failed', error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'x' } } })];
    const r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(429);
    const { error } = await r.json();
    expect(error.code).toBe('subscription_sharing_usage_limit_exceeded');
    expect(error.message).toContain('https://chatgpt.com/settings/usage');
    expect(gateway.seen).toHaveLength(0);
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'chatgpt', status: 200, outcome: 'stream-failed', code: 'subscription_sharing_usage_limit_exceeded' });
  });
});

describe('local/server on the ChatGPT plan: when the agent hangs up', () => {
  it('hanging up during tier selection records client-closed without checking the sign-in or calling a provider', async () => {
    sessionReads = 0;
    let asked!: () => void;
    let answer!: () => void;
    const wasAsked = new Promise<void>((r) => (asked = r));
    const mayAnswer = new Promise<void>((r) => (answer = r));
    await start({
      picker: async () => {
        asked();
        await mayAnswer;
        return { tier: 'frontier', reason: 'said-failed' };
      },
    });
    const hangUp = new AbortController();
    const sent = realFetch(`${server!.url}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${RUN_TOKEN}` }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }), signal: hangUp.signal }).catch(() => 'hung up');
    await wasAsked;
    hangUp.abort();
    expect(await sent).toBe('hung up');
    await new Promise((r) => setTimeout(r, 50));
    answer();
    await vi.waitFor(async () => expect(await saved()).toHaveLength(1));
    expect((await saved())[0]).toMatchObject({ account: 'chatgpt', status: null, outcome: 'client-closed' });
    expect(sessionReads).toBe(0);
    expect(planRequests()).toHaveLength(0);
    expect(gateway.seen).toHaveLength(0);
  });
});

describe('local/server on the ChatGPT plan: no usable sign-in', () => {
  it('api.openai.com cannot be reached: the agent gets a 502 and the log records the network error', async () => {
    await start();
    await fake.close();
    try {
      const r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
      expect(r.status).toBe(502);
      expect((await r.json()).error).toEqual({
        type: 'upstream_unreachable',
        message: expect.stringContaining('ECONNREFUSED'),
      });
      expect(gateway.seen).toHaveLength(0);
      const [line] = await saved();
      expect(line).toMatchObject({ account: 'chatgpt', status: null, outcome: 'unreachable', code: 'ECONNREFUSED' });
    } finally {
      fake = await startFakeOpenAI();
    }
  });

  it('not signed in: a 503 that names phantom settings chatgpt login', async () => {
    await start({ signedIn: false });
    const r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(503);
    expect((await r.json()).error).toEqual({
      type: 'chatgpt_not_signed_in',
      message: expect.stringMatching(/not signed in.*phantom settings chatgpt login/i),
    });
    expect(planRequests()).toHaveLength(0);
    expect(gateway.seen).toHaveLength(0);
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'chatgpt', status: null, outcome: 'not-signed-in' });
    expect(logs[0]).toMatch(/account=chatgpt model=gpt-6\.1-sol status=503 not-signed-in/);
    expect(r.headers.get('x-phantom-local-notice')).toBe('phantom: Frontier (gpt-6.1-sol on chatgpt) has no usable ChatGPT sign-in. Run phantom settings chatgpt login.');
  });

  it('signed in without plan use: also unusable, and the 503 says to allow plan use', async () => {
    fake.behave.scope = 'email offline_access openid profile';
    await start();
    const r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(503);
    expect((await r.json()).error.message).toMatch(/plan use/);
    expect(planRequests()).toHaveLength(0);
  });
});

describe('local/server on the ChatGPT plan: traces hold the chat-shaped answer pi got', () => {
  let traces: TraceLog;
  const traced = async () => {
    await traces.idle();
    const folder = tracesFolder(env);
    return readdirSync(folder).flatMap((file) => readFileSync(path.join(folder, file), 'utf8').trim().split('\n').map((line) => JSON.parse(line)));
  };
  beforeEach(() => {
    traces = traceLog({ env, warn: (line) => warnings.push(line) });
  });

  it("a streamed tool call: pi's body as sent, and the call as pi got it in Chat chunks, never the plan's token", async () => {
    await start({ trace: traces.write });
    fake.behave.events = CALL_EVENTS;
    const body = { stream: true, tools: [exec], messages: [{ role: 'system', content: 'You are pi.' }, { role: 'user', content: PROMPT }] };
    const chunks = dataOf(await (await chat(body)).text()).slice(0, -1);
    const parts = chunks.flatMap((c) => c.choices[0]?.delta.tool_calls ?? []);
    const [trace] = await traced();
    expect(trace.request).toEqual({ model: 'phantom', ...body });
    expect(trace.answer).toMatchObject({
      account: 'chatgpt',
      model: 'gpt-6.1-sol',
      outcome: 'ok',
      text: null,
      tool_calls: [{ id: parts[0].id, type: 'function', function: { name: parts[0].function.name, arguments: '{"cmd":"ls"}' } }],
      finish_reason: chunks.at(-1).choices[0].finish_reason,
      usage: { prompt_tokens: 21, completion_tokens: 4, total_tokens: 25 },
    });
    const file = readdirSync(tracesFolder(env)).map((f) => readFileSync(path.join(tracesFolder(env), f), 'utf8')).join('');
    for (const secret of [...fake.issued.access, ...fake.issued.refresh, GATEWAY_KEY]) expect(file).not.toContain(secret);
  });

  it('stream:false: the one chat.completion pi got', async () => {
    await start({ trace: traces.write });
    fake.behave.events = TEXT_EVENTS;
    const got = await (await chat({ messages: [{ role: 'user', content: 'hi' }] })).json();
    const [trace] = await traced();
    expect(trace.answer).toMatchObject({ text: got.choices[0].message.content, tool_calls: [], finish_reason: got.choices[0].finish_reason, usage: got.usage });
    expect(trace.answer.text).toBe('Hello Connor');
  });
});

describe('local/server on the ChatGPT plan: never prints the token or the prompt', () => {
  it('logs, warnings, the request log and its own error answers hold neither', async () => {
    await start();
    const answers: string[] = [];
    fake.behave.events = TEXT_EVENTS;
    answers.push(await (await chat({ stream: true, messages: [{ role: 'user', content: PROMPT }] })).text());
    fake.behave.responses = { status: 401, body: { error: { code: 'subscription_sharing_invalid_user', message: 'no' } } };
    answers.push(await (await chat({ messages: [{ role: 'user', content: PROMPT }] })).text());
    fake.behave.responses = { status: 429, body: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } };
    answers.push(await (await chat({ messages: [{ role: 'user', content: PROMPT }] })).text());
    await requests!.idle();
    const file = readFileSync(requestLogPaths(env).current, 'utf8');
    expect(file.trim().split('\n')).toHaveLength(3);
    const printed = [...logs, ...warnings, file, answers[1]].join('\n');
    for (const secret of [...fake.issued.access, ...fake.issued.refresh, GATEWAY_KEY, 'PLANTED-PROMPT-TEXT']) expect(printed).not.toContain(secret);
  });
});

describe('local/server on the ChatGPT plan: Claude Code and its Anthropic Messages', () => {
  const claudeCode = (body: object) =>
    realFetch(`${server!.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${RUN_TOKEN}` }, body: JSON.stringify({ model: 'claude-code/phantom', max_tokens: 1000, ...body }) });

  it('a tool call from the plan reaches Claude Code as a tool_use block under the name it sent', async () => {
    await start();
    fake.behave.events = CALL_EVENTS;
    const r = await claudeCode({ stream: true, tools: [{ name: 'exec', description: 'Runs a command.', input_schema: exec.function.parameters }], messages: [{ role: 'user', content: PROMPT }] });
    expect(r.status).toBe(200);
    expect(anthropicMessage(sseEvents(await r.text()))).toMatchObject({ stop_reason: 'tool_use', usage: { input_tokens: 21, output_tokens: 4 }, content: [{ type: 'tool_use', id: 'call_1', name: 'exec', input: { cmd: 'ls' } }] });
    const sent = planRequests()[0].json!;
    expect(sent.input).toEqual([{ type: 'message', role: 'user', content: PROMPT }]);
    expect(sent.max_output_tokens).toBeUndefined();
  });

  it('a plan at its usage limit: a 429 rate_limit_error that says so', async () => {
    await start();
    fake.behave.responses = { status: 429, body: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } } };
    const r = await claudeCode({ stream: true, messages: [{ role: 'user', content: PROMPT }] });
    expect(r.status).toBe(429);
    const body = await r.json();
    expect(body.error.type).toBe('rate_limit_error');
    expect(body.error.message).toMatch(/^Frontier's account chatgpt is at its usage limit\./);
  });
});

describe('local/server on the ChatGPT plan: Codex and its Responses', () => {
  it("Codex's function call comes back from the plan under its own name, with no namespace phantom added", async () => {
    await start();
    fake.behave.events = CALL_EVENTS;
    const r = await realFetch(`${server!.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${RUN_TOKEN}` },
      body: JSON.stringify({ model: 'phantom', stream: true, tools: [{ type: 'function', name: 'exec', description: 'Runs a command.', parameters: exec.function.parameters }], input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: PROMPT }] }] }),
    });
    expect(r.status).toBe(200);
    const result = responsesResult(sseEvents(await r.text()));
    expect(result.items).toEqual([{ id: 'fc_0_call_1', type: 'function_call', status: 'completed', call_id: 'call_1', name: 'exec', arguments: '{"cmd":"ls"}' }]);
    expect(result.response).toMatchObject({ status: 'completed', usage: { input_tokens: 21, output_tokens: 4 } });
    expect(planRequests()[0].json!.tools).toEqual([{ type: 'namespace', name: 'agent', description: expect.any(String), tools: [{ type: 'function', name: 'exec', description: 'Runs a command.', parameters: exec.function.parameters }] }]);
  });
});
