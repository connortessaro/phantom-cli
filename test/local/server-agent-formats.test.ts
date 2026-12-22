import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { recordLine } from '../helpers/record-line.ts';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startLocalServer, type LocalServer, type LocalServerOptions } from '../../src/local/server.mts';
import { parseLocalConfig, type LocalConfig } from '../../src/local/config.mts';
import type { TierPick } from '../../src/local/decide.mts';
import { requestLog, requestLogPaths, type RequestLog, type RequestRecord } from '../../src/local/request-log.mts';
import type { TraceInput } from '../../src/local/traces.mts';
import type { Env } from '../../src/core/state.mts';
import { tenv, cleanDirs } from '../helpers/env.ts';
import { endpointsFor } from '../helpers/endpoints.ts';
import { anthropicMessage, responsesResult, sseEvents } from '../helpers/agent-answers.ts';
import { taskCommand } from '../../src/agents/task.mts';

const realFetch = globalThis.fetch;
const ZAI_KEY = 'planted-zai-placeholder';
const GATEWAY_KEY = 'planted-gateway-placeholder';
const TOKEN = 'planted-run-token-placeholder';
const PROMPT = 'PLANTED-PROMPT-TEXT fix the flux capacitor';

type Seen = { path: string; headers: IncomingMessage['headers']; body: Record<string, unknown> };
type Account = { url: string; seen: Seen[]; answer: (res: ServerResponse) => void; close(): Promise<void> };

async function startAccount(): Promise<Account> {
  const account: Account = { url: '', seen: [], answer: () => {}, close: () => new Promise((r) => server.close(() => r())) };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      account.seen.push({ path: req.url ?? '', headers: req.headers, body: JSON.parse(body) });
      account.answer(res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  account.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return account;
}

const chunk = (delta: object, finish: string | null = null) => ({ id: 'chatcmpl-z1', object: 'chat.completion.chunk', created: 1_800_000_000, model: 'glm-5.4', choices: [{ index: 0, delta, finish_reason: finish }] });
const USAGE = { id: 'chatcmpl-z1', object: 'chat.completion.chunk', created: 1_800_000_000, model: 'glm-5.4', choices: [], usage: { prompt_tokens: 120, completion_tokens: 9, total_tokens: 129 } };

function answersWith(chunks: object[], opts: { done?: boolean; breakAfter?: boolean } = {}) {
  return (res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + (opts.done === false ? '' : 'data: [DONE]\n\n');
    if (opts.breakAfter) res.write(text, () => res.socket?.destroy());
    else res.end(text);
  };
}

const TOOL_TURN = [
  chunk({ role: 'assistant', content: 'Checking ' }),
  chunk({ content: 'the files.' }),
  chunk({ tool_calls: [{ index: 0, id: 'call_7', type: 'function', function: { name: 'Bash', arguments: '{"command":' } }] }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] }),
  chunk({}, 'tool_calls'),
  USAGE,
];

const CONFIG = {
  accounts: { gw: { kind: 'gateway', keyEnv: 'AI_GATEWAY_API_KEY' }, zai: { kind: 'zai-coding-plan', keyEnv: 'ZAI_API_KEY' } },
  tiers: { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'gw', model: 'anthropic/claude-sonnet-5.5' } },
};

let zai: Account;
let gateway: Account;
let server: LocalServer | undefined;
let env: Env;
let logs: string[];
let warnings: string[];
let requests: RequestLog;
let pick: TierPick;
let picked: unknown[];
let traces: TraceInput[];

async function start(extra: Partial<LocalServerOptions> = {}) {
  requests = requestLog({ env, warn: (line) => warnings.push(line) });
  const config = parseLocalConfig(JSON.stringify(CONFIG)) as LocalConfig;
  server = await startLocalServer({
    config,
    keys: { gw: GATEWAY_KEY, zai: ZAI_KEY },
    endpoints: endpointsFor(config, env),
    picker: async (_headers, messages) => {
      picked.push(messages);
      return pick;
    },
    token: TOKEN,
    warn: (line) => warnings.push(line),
    record: (r) => {
      logs.push(recordLine(r));
      requests.write(r);
    },
    trace: (input) => traces.push(input),
    ...extra,
  });
}

async function saved(): Promise<RequestRecord[]> {
  await requests.idle();
  const file = requestLogPaths(env).current;
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
}

const claudeCode = (body: object, headers: Record<string, string> = { 'x-api-key': TOKEN }) =>
  realFetch(`${server!.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...headers }, body: JSON.stringify(body) });

const bash = { name: 'Bash', description: 'Runs a shell command.', input_schema: { type: 'object', properties: { command: { type: 'string' } } } };
const messagesTurn = (stream: boolean) => ({
  model: 'claude-code/phantom',
  max_tokens: 32000,
  stream,
  system: [{ type: 'text', text: 'You are Claude Code.' }],
  tools: [bash],
  messages: [{ role: 'user', content: [{ type: 'text', text: PROMPT }] }],
});

beforeEach(async () => {
  zai = await startAccount();
  gateway = await startAccount();
  env = tenv();
  logs = [];
  warnings = [];
  picked = [];
  traces = [];
  pick = { tier: 'standard', reason: 'router:auto' };
  globalThis.fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://ai-gateway.vercel.sh/')) return realFetch(gateway.url + new URL(url).pathname, init);
    if (url.startsWith('https://api.z.ai/')) return realFetch(zai.url + new URL(url).pathname, init);
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await server?.close();
  server = undefined;
  await requests?.idle();
  await zai.close();
  await gateway.close();
  cleanDirs();
});

describe('local/server: Claude Code (Anthropic Messages) routes like any other agent', () => {
  it('a streamed tool turn: the tier account gets Chat Completions on its own key, Claude Code gets Messages events', async () => {
    await start();
    zai.answer = answersWith(TOOL_TURN);
    const r = await claudeCode(messagesTurn(true));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/event-stream');
    expect(r.headers.get('x-phantom-local-tier')).toBe('standard');
    expect(anthropicMessage(sseEvents(await r.text()))).toMatchObject({
      role: 'assistant',
      model: 'glm-5.4',
      stop_reason: 'tool_use',
      usage: { input_tokens: 120, output_tokens: 9 },
      content: [{ type: 'text', text: 'Checking the files.' }, { type: 'tool_use', id: 'call_7', name: 'Bash', input: { command: 'ls' } }],
    });

    expect(zai.seen).toHaveLength(1);
    expect(zai.seen[0].path).toBe('/api/coding/paas/v4/chat/completions');
    expect(zai.seen[0].headers.authorization).toBe(`Bearer ${ZAI_KEY}`);
    expect(zai.seen[0].headers['x-api-key']).toBeUndefined();
    expect(zai.seen[0].body).toEqual({
      model: 'glm-5.4',
      messages: [{ role: 'system', content: 'You are Claude Code.' }, { role: 'user', content: PROMPT }],
      stream: true,
      stream_options: { include_usage: true },
      tools: [{ type: 'function', function: { name: 'Bash', description: bash.description, parameters: bash.input_schema } }],
      max_completion_tokens: 32000,
    });
    expect(picked).toEqual([zai.seen[0].body.messages]);
    const [record] = await saved();
    expect(record).toMatchObject({ picked: 'standard', account: 'zai', model: 'glm-5.4', stream: true, status: 200, outcome: 'ok', tokens: { in: 120, out: 9 }, messages: 2 });
    expect(logs).toEqual([expect.stringMatching(/picked=standard reason=router:auto account=zai model=glm-5\.4 status=200 tokens=120\+9 /)]);
  });

  it('the tool result Claude Code sends back reaches the account as a tool message, and the next pick sees it', async () => {
    await start();
    zai.answer = answersWith([chunk({ content: 'Two files.' }, 'stop'), USAGE]);
    pick = { tier: 'frontier', reason: 'agent-failed' };
    gateway.answer = zai.answer;
    const r = await claudeCode({
      ...messagesTurn(true),
      messages: [
        { role: 'user', content: PROMPT },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_7', name: 'Bash', input: { command: 'ls' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_7', content: 'a.txt b.txt' }] },
      ],
    });
    expect(anthropicMessage(sseEvents(await r.text()))).toMatchObject({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Two files.' }] });
    expect(gateway.seen[0].headers.authorization).toBe(`Bearer ${GATEWAY_KEY}`);
    expect(gateway.seen[0].body.model).toBe('anthropic/claude-sonnet-5.5');
    expect(gateway.seen[0].body.messages).toEqual([
      { role: 'system', content: 'You are Claude Code.' },
      { role: 'user', content: PROMPT },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_7', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] },
      { role: 'tool', tool_call_id: 'call_7', content: 'a.txt b.txt' },
    ]);
  });

  it('not streamed: the account still streams to phantom, and Claude Code gets one message', async () => {
    await start();
    zai.answer = answersWith(TOOL_TURN);
    const r = await claudeCode(messagesTurn(false));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/json');
    expect(await r.json()).toMatchObject({ type: 'message', stop_reason: 'tool_use', content: [{ type: 'text', text: 'Checking the files.' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] });
    expect(zai.seen[0].body.stream).toBe(true);
    expect((await saved())[0]).toMatchObject({ stream: false, outcome: 'ok', tokens: { in: 120, out: 9 } });
  });

  it('an account that answers with one whole completion instead of a stream still reaches Claude Code', async () => {
    await start();
    zai.answer = (res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c1', model: 'glm-5.4', choices: [{ index: 0, message: { role: 'assistant', content: 'Whole.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"pwd"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
    };
    const message = anthropicMessage(sseEvents(await (await claudeCode(messagesTurn(true))).text()));
    expect(message).toMatchObject({ stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 2 }, content: [{ type: 'text', text: 'Whole.' }, { type: 'tool_use', id: 'call_1', input: { command: 'pwd' } }] });
  });

  it("an account's error reaches Claude Code in Anthropic's error shape, with its status", async () => {
    await start();
    zai.answer = (res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Upstream broke.', type: 'server' } }));
    };
    const r = await claudeCode(messagesTurn(true));
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ type: 'error', error: { type: 'api_error', message: 'Upstream broke.' } });
    expect(warnings).toEqual([]);
    expect((await saved())[0]).toMatchObject({ outcome: 'upstream-error', status: 500 });
  });

  it("both accounts refuse their keys: Claude Code gets an authentication_error naming both, with the fix", async () => {
    await start();
    for (const account of [zai, gateway]) {
      account.answer = (res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key.', type: 'auth' } }));
      };
    }
    const r = await claudeCode(messagesTurn(true));
    expect(r.status).toBe(401);
    const message = 'Both tiers\' accounts refused their keys: Standard\'s account "zai" answered 401 and Frontier\'s account "gw" answered 401. Run phantom doctor to see which key is wrong, then phantom settings to set it.';
    expect(await r.json()).toEqual({ type: 'error', error: { type: 'authentication_error', message } });
    expect(warnings).toEqual([message]);
    expect((await saved())[0]).toMatchObject({ outcome: 'upstream-error', status: 401, account: 'gw' });
  });

  it('an account at its limit: a 429 in plain words, with the limit named, as a rate_limit_error', async () => {
    await start();
    zai.answer = (res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: '1308', message: 'Usage limit reached. Your limit will reset at 2026-12-08 18:00:00' } }));
    };
    const r = await claudeCode(messagesTurn(true));
    expect(r.status).toBe(429);
    const body = await r.json();
    expect(body.type).toBe('error');
    expect(body.error.type).toBe('rate_limit_error');
    expect(body.error.message).toMatch(/Standard/);
    expect(body.error.message).toMatch(/zai/);
  });

  it("an account that can't be reached: a 502 api_error that names the account", async () => {
    await start();
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    }) as unknown as typeof fetch;
    const r = await claudeCode(messagesTurn(true));
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ type: 'error', error: { type: 'api_error', message: 'phantom could not reach account "zai" (ECONNREFUSED).' } });
  });

  it('an account that drops the stream: Claude Code gets an error event after what arrived, and the log says stream-failed', async () => {
    await start();
    zai.answer = answersWith([chunk({ content: 'Hal' })], { done: false, breakAfter: true });
    const message = anthropicMessage(sseEvents(await (await claudeCode(messagesTurn(true))).text()));
    expect(message.content).toEqual([{ type: 'text', text: 'Hal' }]);
    expect(message.error).toEqual({ type: 'api_error', message: 'Account "zai" stopped before it finished the answer.' });
    expect((await saved())[0]).toMatchObject({ outcome: 'stream-failed', status: 200 });
  });

  it('a dropped stream when Claude Code asked for one message: a 502 in its error shape', async () => {
    await start();
    zai.answer = answersWith([chunk({ content: 'Hal' })], { done: false, breakAfter: true });
    const r = await claudeCode(messagesTurn(false));
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ type: 'error', error: { type: 'api_error', message: 'Account "zai" stopped before it finished the answer.' } });
  });

  it("serves only the run's token, sent as x-api-key or Bearer, and refuses a body that isn't JSON in Anthropic's shape", async () => {
    await start();
    zai.answer = answersWith([chunk({ content: 'ok' }, 'stop')]);
    expect((await claudeCode(messagesTurn(true), { 'x-api-key': 'not-the-token' })).status).toBe(401);
    expect((await claudeCode(messagesTurn(true), {})).status).toBe(401);
    expect(zai.seen).toHaveLength(0);
    expect((await claudeCode(messagesTurn(true), { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    const bad = await realFetch(`${server!.url}/v1/messages`, { method: 'POST', headers: { 'x-api-key': TOKEN }, body: 'not json' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ type: 'error', error: { type: 'invalid_request_error', message: 'The request body must be a JSON object.' } });
    expect(JSON.stringify([logs, warnings, zai.seen])).not.toContain(TOKEN);
  });

  it('the trace holds the Chat Completions body phantom routed and the answer as Chat chunks, so phantom replay reads it', async () => {
    await start();
    zai.answer = answersWith(TOOL_TURN);
    await (await claudeCode(messagesTurn(true))).text();
    await saved();
    expect(traces).toHaveLength(1);
    expect(traces[0].request).toEqual(expect.objectContaining({ messages: [{ role: 'system', content: 'You are Claude Code.' }, { role: 'user', content: PROMPT }] }));
    expect(traces[0].received.sse).toBe(true);
    expect(traces[0].received.text).toContain('data: {"id":"chatcmpl-z1"');
  });
});

describe('local/server: Codex (OpenAI Responses) routes like any other agent', () => {
  const codex = (body: object, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) =>
    realFetch(`${server!.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', originator: 'codex_exec', ...headers }, body: JSON.stringify(body) });
  const execCommand = { type: 'function', name: 'exec_command', description: 'Runs a command.', strict: false, parameters: { type: 'object', properties: { cmd: { type: 'string' } } } };
  const multiAgent = { type: 'namespace', name: 'multi_agent_v1', description: 'Helpers.', tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object', properties: {} } }] };
  const responsesTurn = (stream: boolean, input: unknown[] = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: PROMPT }] }]) => ({
    model: 'phantom',
    stream,
    store: false,
    tool_choice: 'auto',
    parallel_tool_calls: true,
    reasoning: { summary: 'auto' },
    tools: [execCommand, multiAgent, { type: 'web_search' }],
    input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are a coding agent running in the Codex CLI.' }] }, ...input],
  });

  it('shares the last task dispatch across concurrent Messages, Responses and Chat Completions requests', async () => {
    let out = '';
    const ready = Promise.withResolvers<void>();
    const decide = vi.fn(async () => {
      if (decide.mock.calls.length === 4) ready.resolve();
      await ready.promise;
      return pick;
    });
    const chat = (headers: Record<string, string>) => realFetch(server!.url + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN, ...headers },
      body: JSON.stringify({ model: 'phantom', messages: [{ role: 'user', content: PROMPT }] }),
    });
    await taskCommand({
      env, argv: ['task', PROMPT, '--json', '--max-requests', '1'], flags: {}, subcommand: undefined, table: false,
      baseUrl: undefined, io: { stdout: s => { out += s; }, stderr: () => {} },
    }, async ({ task }) => {
      await start({ task, opencode: 'edit-signals', picker: decide });
      zai.answer = answersWith([chunk({ role: 'assistant', content: 'done' }, 'stop'), USAGE]);
      const race = () => Promise.all([
        claudeCode(messagesTurn(false), { 'x-api-key': TOKEN, 'x-claude-code-agent-id': 'helper' }),
        codex(responsesTurn(false)),
        chat({ 'x-opencode-session-id': 'ses_test', 'x-phantom-opencode-request-kind': 'primary' }),
        chat({ 'user-agent': 'pi' }),
      ]);
      for (const expected of [1, 0]) {
        const replies = await race();
        expect(replies.filter(r => r.ok)).toHaveLength(expected);
        for (const [i, reply] of replies.entries()) {
          const text = await reply.text();
          if (reply.ok) continue;
          expect(reply.status).toBe(i === 1 ? 400 : 403);
          expect(text).toContain('PHANTOM reached your task limit.');
          expect(text).not.toContain(PROMPT);
        }
      }
      return 0;
    });
    expect(decide).toHaveBeenCalledTimes(4);
    expect(zai.seen).toHaveLength(1);
    expect(gateway.seen).toHaveLength(0);
    expect(JSON.parse(out)).toMatchObject({ dispatches: 1, limit: 'request', verdict: 'unknown' });
    expect(out).not.toContain(PROMPT);
  });

  it('a streamed tool turn: the tier account gets Chat Completions on its own key, Codex gets Responses events with its namespace back', async () => {
    await start();
    zai.answer = answersWith([
      chunk({ role: 'assistant', content: 'On it.' }),
      chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"ls"}' } }] }),
      chunk({ tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'multi_agent_v1__spawn_agent', arguments: '{}' } }] }),
      chunk({}, 'tool_calls'),
      USAGE,
    ]);
    const r = await codex(responsesTurn(true));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/event-stream');
    const result = responsesResult(sseEvents(await r.text()));
    expect(result.text).toBe('On it.');
    expect(result.items).toEqual([
      expect.objectContaining({ type: 'message', content: [{ type: 'output_text', text: 'On it.', annotations: [] }] }),
      expect.objectContaining({ type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}' }),
      expect.objectContaining({ type: 'function_call', call_id: 'call_2', name: 'spawn_agent', namespace: 'multi_agent_v1', arguments: '{}' }),
    ]);
    expect(result.response).toMatchObject({ status: 'completed', usage: { input_tokens: 120, output_tokens: 9 } });

    expect(zai.seen[0].headers.authorization).toBe(`Bearer ${ZAI_KEY}`);
    expect(zai.seen[0].body).toEqual({
      model: 'glm-5.4',
      messages: [{ role: 'system', content: 'You are a coding agent running in the Codex CLI.' }, { role: 'user', content: PROMPT }],
      stream: true,
      stream_options: { include_usage: true },
      tools: [
        { type: 'function', function: { name: 'exec_command', description: 'Runs a command.', parameters: execCommand.parameters } },
        { type: 'function', function: { name: 'multi_agent_v1__spawn_agent', parameters: { type: 'object', properties: {} } } },
      ],
      tool_choice: 'auto',
      parallel_tool_calls: true,
    });
    expect((await saved())[0]).toMatchObject({ picked: 'standard', account: 'zai', stream: true, outcome: 'ok', tokens: { in: 120, out: 9 } });
  });

  it("Codex's next turn sends the calls and their outputs back, and the account gets them as tool calls and tool messages", async () => {
    await start();
    zai.answer = answersWith([chunk({ content: 'Done.' }, 'stop'), USAGE]);
    const r = await codex(responsesTurn(true, [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: PROMPT }] },
      { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'a.txt' },
    ]));
    expect(responsesResult(sseEvents(await r.text())).response).toMatchObject({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }] });
    expect(zai.seen[0].body.messages).toEqual([
      { role: 'system', content: 'You are a coding agent running in the Codex CLI.' },
      { role: 'user', content: PROMPT },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"ls"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'a.txt' },
    ]);
  });

  it("an account's error reaches Codex in OpenAI's error shape, with its status", async () => {
    await start();
    zai.answer = (res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Upstream exploded.' } }));
    };
    const r = await codex(responsesTurn(true));
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: { message: 'Upstream exploded.', type: 'server_error', code: null } });
  });

  it('an account that drops the stream: Codex gets response.failed and retries', async () => {
    await start();
    zai.answer = answersWith([chunk({ content: 'Hal' })], { done: false, breakAfter: true });
    const result = responsesResult(sseEvents(await (await codex(responsesTurn(true))).text()));
    expect(result.response).toMatchObject({ status: 'failed', error: { message: 'Account "zai" stopped before it finished the answer.' } });
  });

  it('not streamed: one response object', async () => {
    await start();
    zai.answer = answersWith([chunk({ content: 'Whole.' }, 'stop'), USAGE]);
    const r = await codex(responsesTurn(false));
    expect(r.headers.get('content-type')).toBe('application/json');
    expect(await r.json()).toMatchObject({ object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Whole.' }] }], usage: { input_tokens: 120 } });
  });

  it("refuses a request without the run's token", async () => {
    await start();
    expect((await codex(responsesTurn(true), { authorization: 'Bearer nope' })).status).toBe(401);
    expect(zai.seen).toHaveLength(0);
  });
});
