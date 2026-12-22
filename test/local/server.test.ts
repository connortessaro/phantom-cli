import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { RUN_TOKEN, recordLine } from '../helpers/record-line.ts';
import path from 'node:path';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { AddressInfo } from 'node:net';
import { startLocalServer, type LocalServer, type LocalServerOptions } from '../../src/local/server.mts';
import { parseLocalConfig, type LocalConfig } from '../../src/local/config.mts';
import { phantomPicker, type Picker, type TierPick } from '../../src/local/decide.mts';
import { requestLog, requestLogPaths, type RequestLog, type RequestRecord } from '../../src/local/request-log.mts';
import { stateDir, type Env } from '../../src/core/state.mts';
import { tenv, cleanDirs, tmp } from '../helpers/env.ts';
import type { Session } from '../../src/chatgpt/session.mts';
import { VERSION } from '../../src/core/version.mts';
import { traceLog, tracesFolder, type TraceLog } from '../../src/local/traces.mts';
import { endpointsFor } from '../helpers/endpoints.ts';
import { taskCommand } from '../../src/agents/task.mts';

const realFetch = globalThis.fetch;
const GATEWAY_KEY = 'planted-gateway-placeholder';
const ZAI_KEY = 'planted-zai-placeholder';
const PROMPT = 'PLANTED-PROMPT-TEXT fix the flux capacitor';

type Seen = { path: string; headers: IncomingMessage['headers']; body: string };
type Fake = { url: string; seen: Seen[]; answer: (res: ServerResponse, seen: Seen) => void; close(): Promise<void> };

async function startFake(): Promise<Fake> {
  const fake: Fake = {
    url: '',
    seen: [],
    answer: (res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c1', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 12, completion_tokens: 3 } }));
    },
    close: () => new Promise((r) => server.close(() => r())),
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const seen = { path: req.url ?? '', headers: req.headers, body };
      fake.seen.push(seen);
      fake.answer(res, seen);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

const CONFIG = {
  accounts: { gw: { kind: 'gateway', keyEnv: 'AI_GATEWAY_API_KEY' }, zai: { kind: 'zai-coding-plan', keyEnv: 'ZAI_API_KEY' } },
  tiers: {
    standard: { account: 'zai', model: 'glm-5.4' },
    frontier: { account: 'gw', model: 'anthropic/claude-sonnet-5.5' },
  },
};

let gateway: Fake;
let zai: Fake;
let server: LocalServer | undefined;
let logs: string[];
let warnings: string[];
let nextPick: TierPick;
let picker: Picker;
let env: Env;
let requests: RequestLog;

async function start(config: object = CONFIG, extra: Partial<LocalServerOptions> = {}) {
  requests = requestLog({ env, warn: (line) => warnings.push(line) });
  const parsed = parseLocalConfig(JSON.stringify(config)) as LocalConfig;
  server = await startLocalServer({
    config: parsed,
    keys: { gw: GATEWAY_KEY, zai: ZAI_KEY },
    endpoints: endpointsFor(parsed, env),
    picker: (headers, messages) => picker(headers, messages),
    token: RUN_TOKEN,
    warn: (line) => warnings.push(line),
    record: (r) => {
      logs.push(recordLine(r));
      requests.write(r);
    },
    ...extra,
  });
  return server;
}

async function saved(): Promise<RequestRecord[]> {
  await requests.idle();
  const file = requestLogPaths(env).current;
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

const chat = (body: string, headers: Record<string, string> = {}, signal?: AbortSignal) =>
  realFetch(`${server!.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${RUN_TOKEN}`, ...headers }, body, signal });

const breaksMidStream = (res: ServerResponse) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n', () => res.socket?.destroy());
};

async function hangUpWhilePicking(body: string) {
  let asked!: () => void;
  let answer!: () => void;
  const wasAsked = new Promise<void>((r) => (asked = r));
  const mayAnswer = new Promise<void>((r) => (answer = r));
  picker = async () => {
    asked();
    await mayAnswer;
    return nextPick;
  };
  const before = logs.length;
  const hangUp = new AbortController();
  const sent = chat(body, {}, hangUp.signal).catch(() => 'hung up');
  await wasAsked;
  hangUp.abort();
  await sent;
  await new Promise((r) => setTimeout(r, 50));
  answer();
  await vi.waitFor(() => expect(logs.length).toBe(before + 1));
  picker = async () => nextPick;
}

const simple = JSON.stringify({ model: 'phantom', messages: [{ role: 'user', content: PROMPT }] });

async function taskReceipt(responses: Response[], maxRequests = 10) {
  let out = '';
  let calls = 0;
  await taskCommand({
    env, argv: ['task', PROMPT, '--json', '--max-requests', String(maxRequests)], flags: {}, subcommand: undefined, table: false, baseUrl: undefined,
    io: { stdout: line => { out += line; }, stderr: () => {} },
  }, async ({ task }) => {
    await start(CONFIG, { task, opencode: 'edit-signals', wait: async () => {},
      fetchChatCompletions: async () => responses[calls++]! });
    await (await chat(simple, { 'x-phantom-opencode-request-kind': 'primary' })).text();
    return 0;
  });
  const receipt = JSON.parse(out);
  expect(receipt.dispatches).toBe(calls);
  expect(receipt.steps).toHaveLength(calls);
  expect(out).not.toContain(PROMPT);
  return receipt;
}

const pinnedMini = 'gpt-5.4-mini-2026-03-17';
const cappedConfig = {
  accounts: { a: { kind:'openai', keyEnv:'OPENAI_API_KEY' }, b: { kind:'openai', keyEnv:'SECOND_API_KEY' } },
  tiers: { standard: { account:'a', model:'gpt-5.4-mini' }, frontier: { account:'b', model:'gpt-5.4' } },
};

async function cappedTask(cap: string, send: NonNullable<LocalServerOptions['fetchChatCompletions']>,
  run: () => Promise<void>, config: object = cappedConfig) {
  let out = '';
  const code = await taskCommand({
    env, argv: ['task', PROMPT, '--json', '--max-usd', cap], flags: {}, subcommand: undefined, table:false,
    baseUrl:undefined, io:{ stdout:line => { out += line; }, stderr:() => {} },
  }, async ({ task }) => {
    await start(config, { task, opencode:'edit-signals', wait:async () => {}, fetchChatCompletions:send });
    await run();
    return 0;
  });
  expect(code).toBe(2);
  expect(out).not.toContain(PROMPT);
  return JSON.parse(out);
}

it.each([
  { name: 'no limits', flags: [] },
  { name: 'time only', flags: ['--timeout-seconds', '60'] },
  { name: 'cost only', flags: ['--max-usd', '1'] },
  { name: 'time and cost', flags: ['--timeout-seconds', '60', '--max-usd', '1'] },
])('delivers and grades a task with $name through the proxy', async ({ flags }) => {
  const send = vi.fn(async () => Response.json({
    model: pinnedMini, usage: { prompt_tokens: 12, completion_tokens: 2 }, service_tier: 'default',
    choices: [{ message: { role: 'assistant', content: 'synthetic-result' }, finish_reason: 'stop' }],
  }));
  let out = '';
  const code = await taskCommand({
    env, argv: ['task', PROMPT, '--json', ...flags, '--', process.execPath, '-e', 'process.exit(0)'],
    flags: {}, subcommand: undefined, table: false, baseUrl: undefined,
    io: { stdout: line => { out += line; }, stderr: () => {} },
  }, async ({ task }) => {
    await start(cappedConfig, { task, opencode: 'edit-signals', fetchChatCompletions: send });
    const result = await chat(simple, { 'x-phantom-opencode-request-kind': 'primary' });
    expect(await result.text()).toContain('synthetic-result');
    return 0;
  });
  expect(code).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
  expect(out).not.toContain(PROMPT);
  expect(out).not.toContain('synthetic-result');
  const receipt = JSON.parse(out);
  expect(receipt).toMatchObject({ routed: true, dispatches: 1, verdict: 'verified', grade: 'pass', limit: null });
  if (flags.includes('--max-usd')) {
    expect(receipt.budget).toMatchObject({ capMicroUsd: 1_000_000, accountedMicroUsd: 18, reservedMicroUsd: 0, remainingMicroUsd: 999_982 });
  } else {
    expect(receipt).not.toHaveProperty('budget');
  }
});

it('limits direct OpenAI calls to the priced snapshot even with repeated input fields', async () => {
  const served = vi.fn(async (_url: string, init: RequestInit) => {
    expect(init.redirect).toBe('error');
    expect(JSON.parse(String(init.body))).toMatchObject({ model:pinnedMini, max_completion_tokens:32000,
      service_tier:'default', stream_options:{include_usage:true}, store:false, n:1 });
    const chunk = { model:pinnedMini, usage:{prompt_tokens:12,completion_tokens:2}, service_tier:'default' };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers:{'content-type':'text/event-stream'} });
  });
  const receipt = await cappedTask('0.444018', served, async () => {
    const body = '{"model":"other","n":5,"stream":true,"max_completion_tokens":32000,"messages":[],"n":1}';
    for (const kind of ['title','primary','primary']) {
      const answer = await chat(body, { 'x-phantom-opencode-request-kind':kind });
      await answer.text();
    }
  });
  expect(served).toHaveBeenCalledTimes(2);
  expect(receipt).toMatchObject({dispatches:2, listPriceMicroUsd:36, limit:'spending',
    budget:{accountedMicroUsd:36, reservedMicroUsd:0, remainingMicroUsd:443982}});
  expect(receipt.steps.map((s: { model:string })=>s.model)).toEqual([pinnedMini,pinnedMini]);
});

it.each([
  ['automatic retry',503], ['account fallback',401],
] as const)('reserves the original attempt and blocks an unaffordable %s', async (_, status) => {
  const send = vi.fn(async () => new Response('', {status,headers:{'retry-after':'1'}}));
  const receipt = await cappedTask('1',send,async () => {
    const response = await chat(simple);
    expect(response.status).toBe(403);
    await response.text();
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(receipt).toMatchObject({dispatches:1, limit:'spending',listPriceMicroUsd:null,
    budget:{accountedMicroUsd:0,reservedMicroUsd:876000,remainingMicroUsd:124000}});
});

it('shares one spend limit across parallel requests and stops before the next decision', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const send = vi.fn(async () => {
    entered.resolve();
    await release.promise;
    return Response.json({model:pinnedMini});
  });
  const decide = vi.fn(picker);
  picker = decide;
  const receipt = await cappedTask('1',send,async () => {
    const first = chat(simple);
    await entered.promise;
    try {
      for (const kind of ['title','primary']) {
        const next = await chat(simple, {'x-phantom-opencode-request-kind':kind});
        expect(next.status).toBe(403);
        await next.text();
      }
    } finally {
      release.resolve();
      await (await first).text();
    }
  });
  expect(decide).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledTimes(1);
  expect(receipt.budget.reservedMicroUsd).toBe(876000);
});

it('retains the entire reservation for incomplete streams and conflicting provider evidence', async () => {
  const chunk = (count:number, service_tier = 'default') => 'data: ' + JSON.stringify({
    model:pinnedMini,service_tier,usage:{prompt_tokens:8,completion_tokens:count},
  }) + '\n\n';
  const done = 'data: [DONE]\n\n';
  const bodies = [chunk(1),chunk(1)+chunk(2)+done,chunk(1,'priority')+done];
  const receipt = await cappedTask('3',async () => new Response(bodies.shift(),{headers:{'content-type':'text/event-stream'}}),async () => {
    for (let i=0; i<3; i++) await (await chat(simple)).text();
  });
  expect(receipt).toMatchObject({dispatches:3,tokens:null,listPriceMicroUsd:null,
    budget:{reservedMicroUsd:3*876000,accountedMicroUsd:0}});
});

it.each([
  ['another provider',{provider:'Azure',service_tier:'default'}],
  ['an unrecognized provider',{provider:'private-provider',service_tier:'default'}],
  ['an unconfirmed service tier',{}],
] as const)('holds the full quote when a direct response identifies %s', async (_, fields) => {
  const send = vi.fn(async () => Response.json({model:pinnedMini,...fields,usage:{prompt_tokens:12,completion_tokens:2}}));
  const receipt = await cappedTask('1',send,async () => {
    await (await chat(simple)).text();
    await (await chat(simple)).text();
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(receipt).toMatchObject({dispatches:1, limit:'spending', listPriceMicroUsd:null,
    budget:{accountedMicroUsd:0,reservedMicroUsd:876000,remainingMicroUsd:124000}});
  expect(JSON.stringify(receipt)).not.toContain('private-provider');
});

it('never sends capped work through an unsupported gateway', async () => {
  const send = vi.fn(async () => Response.json({}));
  const receipt = await cappedTask('40',send,async () => {
    expect((await chat(simple)).status).toBe(403);
  }, CONFIG);
  expect(send).not.toHaveBeenCalled();
  expect(receipt).toMatchObject({dispatches:0,limit:'unpriced'});
});

async function fixedRecovery(tier: 'standard' | 'frontier', outcome: 'ok' | 'refused' | 'image' | 'large' | 'cost' | 'unclassified' = 'ok') {
  const root = tmp();
  const filename = path.join(root, 'task.json');
  const answer = path.join(root, 'answer');
  const checker = path.join(root, 'check.cjs');
  writeFileSync(answer, 'initial');
  writeFileSync(checker, 'process.exit(require("node:fs").readFileSync(process.argv[2],"utf8")==="fixed"?0:1)');
  writeFileSync(filename, JSON.stringify({ version:1, goal:PROMPT, files:[answer], protect:[checker],
    checks:[{id:'behavior',criterion:'Fix it',command:[process.execPath,checker,answer]}] }));
  const startTier = tier === 'standard' ? 'frontier' : 'standard';
  const askForTier = vi.fn(async () => ({ tier:startTier, reason:'router:dimensions', heldRequests:2 } as const));
  const sent: string[] = [];
  const headers = { 'x-phantom-opencode-request-kind':'primary', 'x-opencode-session-id':'ses_original' };
  const argv = ['task','--contract',filename,'--retry-on-failure='+tier,'--json'];
  if (outcome === 'cost') argv.push('--max-usd','1');
  let out = '';
  await taskCommand({ env,argv,flags:{},subcommand:undefined,table:false,baseUrl:undefined,
    io:{stdout:s=>{out+=s;},stderr:()=>{}} }, async ({task})=>{
    await start(cappedConfig, {task, opencode:'edit-signals',
      picker:phantomPicker({askForTier,warn:()=>{},maxMoveUpTokens:200,
        imageReaders:async()=>({standard:true,frontier:false})}),
      fetchChatCompletions:async (_url,init)=>{
        const model = JSON.parse(String(init.body)).model;
        sent.push(model);
        if (outcome==='refused' && model==='gpt-5.4') return new Response('',{status:401});
        return Response.json({model,usage:{prompt_tokens:100,completion_tokens:20}});
      },
    });
    await (await chat(simple,headers)).text();
    expect(await task!.recovery!.next(0,async()=>{})).not.toBeNull();
    if (outcome==='ok') await (await chat(simple, {...headers,'x-phantom-opencode-request-kind':'title'})).text();
    const content = outcome==='image' ? [{type:'image_url',image_url:{url:'data:image/png;base64,YQ=='}}]
      : outcome==='large' ? 'x'.repeat(6000) : undefined;
    const body = content ? JSON.stringify({messages:[{role:'user',content}]}) : simple;
    const response = await chat(body,outcome==='unclassified'?{}:headers);
    await response.text();
    expect(response.status).toBe(outcome==='ok'?200:outcome==='refused'?401:403);
    if (outcome==='ok') {
      await (await chat(simple,headers)).text();
      writeFileSync(answer,'fixed');
    }
    return response.ok?0:1;
  });
  expect(askForTier).toHaveBeenCalledTimes(1);
  return {sent,receipt:JSON.parse(out)};
}

it.each(['frontier','standard'] as const)('pins only the verified primary retry to %s, leaving the title on Standard',async tier=>{
  const {sent,receipt}=await fixedRecovery(tier);
  const model=cappedConfig.tiers[tier].model;
  expect(sent).toEqual([tier==='frontier'?'gpt-5.4-mini':'gpt-5.4','gpt-5.4-mini',model,model]);
  expect(receipt).toMatchObject({verdict:'verified',recovery:{status:'retried',requestedTier:tier}});
  expect(receipt.steps.slice(2)).toMatchObject([{target:tier,reason:'your retry choice'},{target:tier,reason:'your retry choice'}]);
});

it.each(['refused','image','large','cost','unclassified'] as const)('stops a pinned retry without switching accounts or relaxing limits for %s',async outcome=>{
  const {sent,receipt}=await fixedRecovery('frontier',outcome);
  expect(sent).toEqual(outcome==='refused'?['gpt-5.4-mini','gpt-5.4']:[outcome==='cost'?pinnedMini:'gpt-5.4-mini']);
  expect(receipt.routed).toBe(false);
  if (outcome==='cost') expect(receipt.limit).toBe('spending');
});

it('rejects a different or absent main session before sending recovery work to the router', async () => {
  const root = tmp();
  const filename = path.join(root, 'task.json');
  const checker = path.join(root, 'check.cjs');
  const result = path.join(root, 'answer');
  writeFileSync(result, 'partial');
  writeFileSync(checker, 'process.exit(1)');
  writeFileSync(filename, JSON.stringify({ version: 1, goal: PROMPT, files: [result], protect: [checker],
    checks: [{ id: 'rates', criterion: 'Keep rates valid.', command: [process.execPath, checker] }] }));
  let out = '';
  const pick = vi.fn(async () => nextPick);
  const opened = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const send = vi.fn(async () => Response.json({ model: CONFIG.tiers.standard.model }));
  const headers = { 'x-phantom-opencode-request-kind': 'primary', 'x-opencode-session-id': 'ses_original' };
  const code = await taskCommand({
    env, argv: ['task', '--contract', filename, '--retry-on-failure', '--json'], flags: {}, subcommand: undefined,
    table: false, baseUrl: undefined, io: { stdout: s => { out += s; }, stderr: () => {} },
  }, async ({ task }) => {
    await start(CONFIG, { task, opencode: 'edit-signals', picker: pick, fetchChatCompletions: send });
    await (await chat(simple, headers)).text();
    pick.mockImplementationOnce(async () => {
      opened.resolve();
      await release.promise;
      return nextPick;
    });
    const late = chat(simple, headers);
    await opened.promise;
    const during: number[] = [];
    const args = await task!.recovery!.next(0, async () => {
      for (const kind of ['primary', 'title']) {
        const response = await chat(simple, { ...headers, 'x-phantom-opencode-request-kind': kind });
        during.push(response.status);
        await response.text();
      }
    });
    release.resolve();
    const response = await late;
    await response.text();
    expect(args?.slice(0, 3)).toEqual(['run', '--session', 'ses_original']);
    expect(during).toEqual([403, 403]);
    expect(response.status).toBe(403);
    for (const id of ['', 'ses_other']) {
      const denied = await chat(simple, { ...headers, 'x-opencode-session-id': id });
      expect(denied.status).toBe(403);
      expect(await denied.text()).toContain('task_session');
    }
    expect(pick).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
    await (await chat(simple, headers)).text();
    return 0;
  });
  expect(code).toBe(1);
  expect(send).toHaveBeenCalledTimes(2);
  expect(JSON.parse(out)).toMatchObject({ dispatches: 2, recovery: { status: 'retried', afterDispatches: 1 } });
  expect(out + JSON.stringify(await saved())).not.toContain('ses_');
});

it('stops before sending more task messages to the tier service after the final allowed dispatch', async () => {
  const pick = vi.fn(async () => nextPick);
  const send = vi.fn(async () => Response.json({ model: CONFIG.tiers.standard.model }));
  let out = '';
  await taskCommand({
    env, argv: ['task', PROMPT, '--json', '--max-requests', '1'], flags: {}, subcommand: undefined, table: false,
    baseUrl: undefined, io: { stdout: s => { out += s; }, stderr: () => {} },
  }, async ({ task }) => {
    await start(CONFIG, { task, opencode: 'edit-signals', picker: pick, fetchChatCompletions: send });
    await (await chat(simple, { 'x-phantom-opencode-request-kind': 'primary' })).text();
    for (const kind of ['primary', 'title']) {
      const denied = await chat(simple, { 'x-phantom-opencode-request-kind': kind });
      expect(denied.status).toBe(403);
      expect(await denied.text()).toContain('task_limit');
    }
    return 0;
  });
  expect(pick).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(out)).toMatchObject({ limit: 'request', dispatches: 1, verdict: 'unknown' });
});

it('records a retry and credential fallback once each under the same decision', async () => {
  nextPick = { tier: 'standard', reason: 'router:auto', heldRequests: 2 };
  const receipt = await taskReceipt([
    new Response('', { status: 503, headers: { 'retry-after': '1' } }),
    new Response('', { status: 401 }),
    Response.json({ model: CONFIG.tiers.frontier.model, usage: { prompt_tokens: 3, completion_tokens: 1 } }),
  ]);
  const [retry, refusal, final] = receipt.steps;
  expect(receipt.coverage).toMatchObject({ attempts: 3, observed: 3, tokens: 1, matched: 1, missing: 0 });
  expect(retry.execution.completion).toBe('error');
  expect(refusal.execution.completion).toBe('error');
  expect(final.execution.via).toBe('vercel');
  expect(final.execution.upstream).toBeNull();
  expect(new Set([retry.attemptId, refusal.attemptId, final.attemptId]).size).toBe(3);
  expect(receipt.steps).toMatchObject([
    { target: 'standard', status: 503, outcome: 'upstream-error', servedModel: null },
    { target: 'standard', status: 401, outcome: 'upstream-error', servedModel: null },
    { target: 'frontier', status: 200, outcome: 'ok', servedModel: CONFIG.tiers.frontier.model },
  ]);
  for (const step of receipt.steps) expect(step).toMatchObject({ requestId: final.requestId, picked: 'standard', heldRequests: 2 });
  expect(receipt.tokens).toBeNull();
  expect(receipt.listPriceMicroUsd).toBeNull();
  expect(await saved()).toHaveLength(1);
});

it('retains a failed call when a retry would exceed the task allowance', async () => {
  const receipt = await taskReceipt([new Response('', { status: 429, headers: { 'retry-after': '1' } })], 1);
  expect(receipt).toMatchObject({ dispatches: 1, limit: 'request', verdict: 'unknown', steps: [{ status: 429, outcome: 'upstream-error' }] });
});

it.each([
  [[], 'unknown', null],
  [[CONFIG.tiers.standard.model], 'matched', CONFIG.tiers.standard.model],
  [[PROMPT], 'different', null],
  [[CONFIG.tiers.standard.model, PROMPT], 'conflicting', null],
] as const)('observes streamed model evidence without trusting arbitrary output %j', async (models, evidence, model) => {
  const rows = models.map(name => ({ model: name, choices: [] }));
  const chunks = [...rows, { usage: { prompt_tokens: -1, completion_tokens: 3 } }];
  const body = chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n';
  const receipt = await taskReceipt([new Response(body, { headers: { 'content-type': 'text/event-stream' } })]);
  expect(receipt.steps).toMatchObject([{ modelEvidence: evidence, servedModel: model, tokens: null }]);
  expect(receipt.listPriceMicroUsd).toBeNull();
  expect(JSON.stringify(await saved())).not.toContain(PROMPT);
});

beforeEach(async () => {
  gateway = await startFake();
  zai = await startFake();
  logs = [];
  warnings = [];
  env = tenv();
  nextPick = { tier: 'standard', reason: 'router:auto' };
  picker = async () => nextPick;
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
  await gateway.close();
  await zai.close();
  cleanDirs();
});

describe('local/server: where each request goes', () => {
  it('isolates Pi compaction even with identical messages and ignores unknown phase labels for learning', async () => {
    const askForTier = vi.fn(async () => ({ tier: 'standard' as const, reason: 'fixture', heldRequests: 0 }));
    const observe = vi.fn();
    await start(CONFIG, { agent: 'pi', picker: phantomPicker({ askForTier, warn: () => {} }), learning: { observe, save: () => {} } });
    for (const [phase,version] of [['','1.7.0'],['compaction','1.7.0'],['compaction','1.7.0'],['private-phase','1.7.0'],['compaction','1.8.0'],['','1.7.0']]) {
      const response = await chat(simple, {
        'user-agent': 'pi/' + version, 'x-phantom-pi-process': 'main', 'x-phantom-pi-check-exit': 'private-tool:1',
        ...(phase && { 'x-phantom-pi-phase': phase }),
      });
      expect(response.status).toBe(200);
      await response.text();
    }
    const records = await saved();
    expect(records.map(r => r.origin?.role)).toEqual(['main','compaction','compaction','unknown','unknown','main']);
    expect(records[0].conversation).not.toBe(records[1].conversation);
    expect(records[1].conversation).toBe(records[2].conversation);
    expect(records[0].conversation).toBe(records[5].conversation);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(askForTier).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(records)).not.toContain('private-phase');
    expect(zai.seen.every(r => !('x-phantom-pi-phase' in r.headers))).toBe(true);
    expect(zai.seen.every(r => !('x-phantom-pi-check-exit' in r.headers))).toBe(true);
    expect(JSON.stringify(records)).not.toContain('private-tool');
  });

  it('separates two Codex side threads with identical messages from titles, compaction and the main turn', async () => {
    const askForTier = vi.fn(async () => ({ tier: 'frontier' as const, reason: 'fixture', heldRequests: 2 }));
    const observe = vi.fn();
    await start(CONFIG, {
      agent: 'codex', codexVersion: '0.179.0', independent: true,
      picker: phantomPicker({ askForTier, warn: () => {} }), learning: { observe, save: () => {} },
    });
    const send = async (source: string, thread: string, kind = 'turn', more = false) => {
      const turn = { thread_source: source, thread_id: thread, session_id: thread, request_kind: kind,
        ...(source === 'tui_side_chat' && { forked_from_thread_id: 'private-root' }) };
      const body = JSON.parse(simple);
      if (more) body.messages.push({ role: 'assistant', content: 'next' });
      const response = await chat(JSON.stringify(body), {
        'thread-id': thread, 'session-id': thread, 'x-codex-turn-metadata': JSON.stringify(turn),
      });
      expect(response.status).toBe(200);
      await response.text();
    };
    await send('user', 'private-root');
    await send('thread_title', 'private-title');
    await send('tui_side_chat', 'private-one');
    await send('tui_side_chat', 'private-two');
    await send('tui_side_chat', 'private-one');
    await send('tui_side_chat', 'private-one', 'turn', true);
    await send('user', 'private-root', 'compaction');
    await send('user', 'private-root', 'turn', true);
    const records = await saved();
    expect(records.map(r => r.origin?.role)).toEqual(['main','title','side','side','side','side','compaction','main']);
    expect(records[1]).toMatchObject({ picked: 'standard', reason: 'helper' });
    expect(askForTier.mock.calls.map((args: unknown[]) => [args[1], args[3]])).toEqual([
      [null,0], [null,0], [null,0], [null,2], [null,0], [null,2],
    ]);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(new Set(records.map(r => r.conversation)).size).toBe(5);
    expect(new Set(records.map(r => r.execution?.conditions)).size).toBe(4);
    expect(JSON.stringify(records)).not.toContain('private-');
    expect([...gateway.seen, ...zai.seen].every(request => !JSON.stringify(request).includes('private-'))).toBe(true);
  });

  it('keeps unlabeled Pi calls out of parent routing and sends only the selected provider data upstream', async () => {
    const askForTier = vi.fn(async () => ({ tier: 'frontier' as const, reason: 'router:auto', heldRequests: 2 }));
    const observe = vi.fn(() => undefined);
    const worker = '01234567-890a-4bcd-9876-543210fedcba';
    await start(CONFIG, { agent: 'pi', independent: true, connected: true, picker: phantomPicker({ askForTier, warn: vi.fn() }),
      learning: { observe, save: vi.fn() } });
    for (const id of [null, 'unknown', 'main', worker]) {
      const res = await chat(simple, { 'user-agent': 'pi/1.7.0', ...(id && { 'x-phantom-pi-process': id }) });
      expect(res.headers.get('x-phantom-local-tier')).toBe(id === null || id === 'unknown' ? 'standard' : 'frontier');
      await res.text();
    }
    expect(askForTier).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(zai.seen).toHaveLength(2);
    expect(gateway.seen).toHaveLength(2);
    const external = JSON.stringify([gateway.seen, zai.seen, await saved(), askForTier.mock.calls]);
    expect(external).not.toContain('x-phantom-pi-process');
    expect(external).not.toContain(worker);
  });

  it.each([true, false])('routes and learns only from individually identified and approved Claude Code workers (approved %s)', async (independent) => {
    const session = '01234567-890a-4bcd-9876-543210fedcba';
    const first = 'a1234567890abcdef';
    const second = 'aaa0123456789abcd';
    const askForTier = vi.fn(async () => ({ tier: 'frontier' as const, reason: 'router:auto', heldRequests: 2 }));
    const observe = vi.fn(() => undefined);
    await start(CONFIG, { agent: 'claude', independent, connected: true, picker: phantomPicker({ askForTier, warn: vi.fn() }),
      learning: { observe, save: vi.fn() } });
    const steps = [simple, JSON.stringify({ messages: [...JSON.parse(simple).messages, { role: 'tool', content: 'step' }] })];
    const send = async (worker: string, step = 0, version = '2.1.353') => {
      const response = await chat(steps[step], {
        'x-claude-code-agent-id': worker, 'x-claude-code-session-id': session, 'user-agent': 'claude-cli/' + version,
      });
      await response.text();
      return response.headers.get('x-phantom-local-tier');
    };
    expect(await send('malformed')).toBe('standard');
    expect(await send(first, 0, '2.1.354')).toBe('standard');
    expect(observe).not.toHaveBeenCalled();
    for (const [id, step] of [[first, 0], [second, 0], [first, 0], [first, 1]] as const) {
      expect(await send(id, step)).toBe(independent ? 'frontier' : 'standard');
    }
    expect(askForTier.mock.calls.map((args: unknown[]) => [args[1], args[3]])).toEqual(independent ? [[null, 0], [null, 0], [null, 2]] : []);
    const tasks = observe.mock.calls.map((args: unknown[]) => args[0]);
    expect(new Set(tasks).size).toBe(independent ? 2 : 0);
    if (independent) expect(tasks).toEqual([tasks[0], tasks[1], tasks[0], tasks[0]]);
    const external = JSON.stringify([await saved(), logs, gateway.seen, zai.seen]);
    for (const id of [session, first, second]) expect(external).not.toContain(id);
  });

  it('each request goes to the tier phantom picks: Standard to its account and model, Frontier to its own', async () => {
    await start();
    nextPick = { tier: 'standard', reason: 'router:auto' };
    const a = await chat(simple);
    expect(a.status).toBe(200);
    expect(a.headers.get('x-phantom-local-tier')).toBe('standard');
    expect(a.headers.get('x-phantom-local-reason')).toBe('router:auto');
    expect(a.headers.get('x-phantom-local-mode')).toBeNull();
    expect(zai.seen).toHaveLength(1);
    expect(zai.seen[0].path).toBe('/api/coding/paas/v4/chat/completions');
    expect(zai.seen[0].headers.authorization).toBe(`Bearer ${ZAI_KEY}`);
    expect(JSON.parse(zai.seen[0].body).model).toBe('glm-5.4');

    nextPick = { tier: 'frontier', reason: 'said-failed' };
    const b = await chat(simple);
    expect(b.headers.get('x-phantom-local-tier')).toBe('frontier');
    expect(gateway.seen).toHaveLength(1);
    expect(gateway.seen[0].path).toBe('/v1/chat/completions');
    expect(gateway.seen[0].headers.authorization).toBe(`Bearer ${GATEWAY_KEY}`);
    expect(JSON.parse(gateway.seen[0].body).model).toBe('anthropic/claude-sonnet-5.5');
    expect(logs).toEqual([
      expect.stringMatching(/^\S+ picked=standard reason=router:auto account=zai model=glm-5\.4 status=200 tokens=12\+3 ms=\d+$/),
      expect.stringMatching(/^\S+ picked=frontier reason=said-failed account=gw model=anthropic\/claude-sonnet-5\.5 status=200 tokens=12\+3 ms=\d+$/),
    ]);
  });

  it('a catalog provider phantom names nowhere gets Chat Completions at its URL, with its key as a Bearer header and the body unchanged except model', async () => {
    const deepseek = await startFake();
    const DEEPSEEK_KEY = 'planted-deepseek-placeholder';
    const route = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://api.deepseek.com/')) return realFetch(deepseek.url + new URL(url).pathname, init);
      return route(input, init);
    }) as unknown as typeof fetch;
    const config = { accounts: { ...CONFIG.accounts, deepseek: { kind: 'deepseek', key: { from: 'saved' } } }, tiers: { ...CONFIG.tiers, standard: { account: 'deepseek', model: 'deepseek-v4-flash' } } };
    await start(config, { keys: { deepseek: DEEPSEEK_KEY, gw: GATEWAY_KEY } });
    const body = JSON.stringify({ model: 'phantom', messages: [{ role: 'user', content: PROMPT }], temperature: 0.2 });
    expect((await chat(body)).status).toBe(200);
    expect(deepseek.seen).toHaveLength(1);
    expect(deepseek.seen[0].path).toBe('/chat/completions');
    expect(deepseek.seen[0].headers.authorization).toBe(`Bearer ${DEEPSEEK_KEY}`);
    expect(JSON.parse(deepseek.seen[0].body)).toEqual({ ...JSON.parse(body), model: 'deepseek-v4-flash' });
    expect(zai.seen).toEqual([]);
    await deepseek.close();
  });

  it('a local.json an older phantom wrote with "mode": "shadow" still sends a Standard pick to Standard', async () => {
    await start({ ...CONFIG, mode: 'shadow' });
    nextPick = { tier: 'standard', reason: 'router:auto' };
    const r = await chat(simple);
    expect(r.status).toBe(200);
    expect(r.headers.get('x-phantom-local-tier')).toBe('standard');
    expect(r.headers.get('x-phantom-local-mode')).toBeNull();
    expect(zai.seen).toHaveLength(1);
    expect(gateway.seen).toHaveLength(0);
    expect(logs[0]).toMatch(/^\S+ picked=standard reason=router:auto account=zai model=glm-5\.4 status=200/);
  });

  it("sends none of the agent's headers: its auth, session and tool name stay on this computer", async () => {
    await start();
    await chat(simple, { 'x-claude-code-session-id': 's1', 'user-agent': 'opencode/1.0', 'x-api-key': 'agent-key' });
    const h = zai.seen[0].headers;
    expect(h['user-agent']).toMatch(/^phantom-local\//);
    expect(h['x-claude-code-session-id']).toBeUndefined();
    expect(h['x-api-key']).toBeUndefined();
    expect(h.authorization).toBe(`Bearer ${ZAI_KEY}`);
  });
});

it('blocks a model call if routing turns off while the plan session is being read', async () => {
  const started = Promise.withResolvers<void>();
  const credentials = Promise.withResolvers<Session>();
  let blocked = false;
  const deny = vi.fn();
  await start({
    ...CONFIG,
    accounts: { ...CONFIG.accounts, plan: { kind: 'chatgpt-plan' } },
    tiers: { ...CONFIG.tiers, standard: { account: 'plan', model: 'fixture' } },
  }, {
    chatgpt: () => {
      started.resolve();
      return credentials.promise;
    },
    blocked: () => blocked ? 'PHANTOM is off.' : null,
    policyDenied: deny,
  });
  const answer = chat(simple);
  await started.promise;
  blocked = true;
  credentials.resolve({
    kind: 'signed-in',
    account: {
      email: 'fixture@example.test',
      issuer: 'https://example.test',
      subject: 'test',
      client_id: 'test',
      ext_agent_host_id: 'test',
      id_token: 'fixture-id',
      access_token: 'fixture-access',
      refresh_token: 'fixture-refresh',
      token_type: 'Bearer',
      expires_in: 3600,
      scopes: [],
      saved_at: '2026-01-01T00:00:00Z',
    },
  });
  expect((await answer).status).toBe(403);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(deny).toHaveBeenCalledOnce();
});

describe('local/server: what passes through unchanged', () => {
  it('a tool-call request reaches the account byte for byte except its model', async () => {
    await start();
    const sent = `{"model":  "phantom",
  "messages":[{"role":"user","content":"run ls"},{"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"bash","arguments":"{\\"cmd\\":\\"ls\\"}"}}]},{"role":"tool","tool_call_id":"call_1","content":"a.txt\\n"}],
  "tools":[{"type":"function","function":{"name":"bash","parameters":{"type":"object","properties":{"cmd":{"type":"string"}}}}}],
  "tool_choice":"auto", "temperature": 1.0, "x_unknown": {"keep": "\\u00e9"} }`;
    await chat(sent);
    expect(zai.seen[0].body).toBe(sent.replace('"phantom"', '"glm-5.4"'));
  });

  it('a body with no model reaches the account with its tier\'s model added, and nothing else changed', async () => {
    await start();
    await chat('{"messages":[]}');
    expect(JSON.parse(zai.seen[0].body)).toEqual({ messages: [], model: 'glm-5.4' });
  });

  it('a streamed answer comes back chunk for chunk, with its usage logged', async () => {
    await start();
    const chunks = [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"bash","arguments":"{}"}}]}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":7}}\n\n',
      'data: [DONE]\n\n',
    ];
    zai.answer = (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'z1' });
      for (const c of chunks) res.write(c);
      res.end();
    };
    const r = await chat(JSON.stringify({ model: 'x', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: PROMPT }] }));
    expect(r.headers.get('content-type')).toBe('text/event-stream');
    expect(r.headers.get('x-request-id')).toBe('z1');
    expect(await r.text()).toBe(chunks.join(''));
    expect(JSON.parse(zai.seen[0].body).stream).toBe(true);
    expect(logs[0]).toMatch(/status=200 tokens=40\+7 ms=\d+$/);
  });

  it('an account that drops the connection mid-answer: the agent sees a broken answer, not a finished one', async () => {
    await start();
    zai.answer = breaksMidStream;
    const r = await chat(JSON.stringify({ model: 'x', stream: true, messages: [{ role: 'user', content: PROMPT }] }));
    expect(r.status).toBe(200);
    await expect(r.text()).rejects.toThrow();
    await vi.waitFor(() => expect(logs).toHaveLength(1));
    expect(logs[0]).toMatch(/ account=zai model=glm-5\.4 status=200 stream-failed ms=\d+$/);
  });
});

describe('local/server: when the agent hangs up', () => {
  it('while the picker is still deciding: nothing goes to any account, and the log says client-closed', async () => {
    await start();
    await hangUpWhilePicking(simple);
    expect(zai.seen).toHaveLength(0);
    expect(gateway.seen).toHaveLength(0);
    expect(logs[0]).toMatch(/^\S+ picked=standard reason=router:auto account=zai model=glm-5\.4 status=client-closed ms=\d+$/);
  });

  it('while the account is still thinking: client-closed', async () => {
    await start();
    let thinking!: () => void;
    const asked = new Promise<void>((r) => (thinking = r));
    let upstream: ServerResponse | undefined;
    zai.answer = (res) => {
      upstream = res;
      thinking();
    };
    const hangUp = new AbortController();
    const sent = chat(simple, {}, hangUp.signal).catch(() => 'hung up');
    await asked;
    hangUp.abort();
    expect(await sent).toBe('hung up');
    await vi.waitFor(async () => expect(await saved()).toHaveLength(1));
    upstream?.end();
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'zai', status: null, outcome: 'client-closed' });
    expect(gateway.seen).toHaveLength(0);
  });
});

describe('local/server: when an account says no', () => {
  const refuses = (status: number) => (res: ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"bad key"}}');
  };

  it.each([401, 403])("%i from the chosen tier's account: the request goes once to the other tier's account, and pi and the run summary say which key was refused", async (status) => {
    await start();
    zai.answer = refuses(status);
    const r = await chat(simple);
    expect(r.status).toBe(200);
    expect((await r.json()).choices[0].message.content).toBe('ok');
    expect(zai.seen).toHaveLength(1);
    expect(gateway.seen).toHaveLength(1);
    expect(JSON.parse(gateway.seen[0].body).model).toBe('anthropic/claude-sonnet-5.5');
    expect(gateway.seen[0].headers.authorization).toBe(`Bearer ${GATEWAY_KEY}`);
    const refused = `Standard's account "zai" refused its key (HTTP ${status}), so Frontier's account "gw" answered. Run phantom doctor to see which key is wrong, then phantom settings to set it.`;
    expect(r.headers.get('x-phantom-local-notice')).toBe(`phantom: ${refused}`);
    expect(warnings).toEqual([refused]);
    expect(await saved()).toEqual([expect.objectContaining({ picked: 'standard', account: 'gw', status: 200, outcome: 'ok' })]);
  });

  it("both tiers' accounts refuse their keys: one clear error naming both accounts and the fix, and no key in it", async () => {
    await start();
    zai.answer = refuses(401);
    gateway.answer = refuses(403);
    const r = await chat(simple);
    expect(r.status).toBe(403);
    const message = 'Both tiers\' accounts refused their keys: Standard\'s account "zai" answered 401 and Frontier\'s account "gw" answered 403. Run phantom doctor to see which key is wrong, then phantom settings to set it.';
    expect(await r.json()).toEqual({ error: { type: 'keys_refused', message } });
    expect(r.headers.get('x-phantom-local-notice')).toBe(`phantom: Frontier (anthropic/claude-sonnet-5.5 on gw): ${message}`);
    expect(zai.seen).toHaveLength(1);
    expect(gateway.seen).toHaveLength(1);
    expect(await saved()).toEqual([expect.objectContaining({ account: 'gw', status: 403, outcome: 'upstream-error' })]);
    for (const key of [GATEWAY_KEY, ZAI_KEY]) expect([message, ...warnings, ...logs].join('\n')).not.toContain(key);
  });

  it('both tiers on one account that refuses its key: asks it once, and passes the refusal through as before', async () => {
    await start({ ...CONFIG, tiers: { standard: CONFIG.tiers.standard, frontier: { account: 'zai', model: 'glm-5.4-plus' } } });
    zai.answer = refuses(401);
    const r = await chat(simple);
    expect(r.status).toBe(401);
    expect(await r.text()).toBe('{"error":{"message":"bad key"}}');
    expect(zai.seen).toHaveLength(1);
    expect(gateway.seen).toHaveLength(0);
    expect(await saved()).toEqual([expect.objectContaining({ account: 'zai', status: 401, outcome: 'upstream-error' })]);
  });

  it('masks a key pasted as an account name in the 502 text', async () => {
    const named = 'Zx9planted0account0name0key0';
    const config = { accounts: { [named]: CONFIG.accounts.zai, gw: CONFIG.accounts.gw }, tiers: { ...CONFIG.tiers, standard: { account: named, model: 'glm-5.4' } } };
    await start(config, { keys: { [named]: ZAI_KEY, gw: GATEWAY_KEY } });
    zai.answer = (res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{}');
    };
    await (await chat(simple)).text();
    expect(warnings.join('\n')).not.toContain(named);
    await zai.close();
    const r = await chat(simple);
    expect(r.status).toBe(502);
    expect(await r.text()).toContain('could not reach account \\"Zx9p****\\"');
    expect(warnings.join('\n')).not.toContain(named);
    zai = await startFake();
  });

  it.each([500, 503])('returns %i from the selected provider, tries no other account, and blames no key', async (status) => {
    await start();
    zai.answer = (res) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"slow down"}}');
    };
    const r = await chat(simple);
    expect(r.status).toBe(status);
    expect(r.headers.get('x-phantom-local-notice')).toBe(`phantom: Standard (glm-5.4 on zai) answered ${status}.`);
    expect(warnings.join('\n')).not.toMatch(/key/i);
    expect(await r.json()).toEqual({ error: { message: 'slow down' } });
    expect(zai.seen).toHaveLength(1);
    expect(gateway.seen).toHaveLength(0);
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'zai', model: 'glm-5.4', status, outcome: 'upstream-error' });
  });

  it('429: answers from the selected provider and tries no other account', async () => {
    await start();
    zai.answer = (res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"slow down"}}');
    };
    const r = await chat(simple);
    expect(r.status).toBe(429);
    expect((await r.json()).error.message).toContain('slow down');
    expect(zai.seen).toHaveLength(1);
    expect(gateway.seen).toHaveLength(0);
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'zai', model: 'glm-5.4', status: 429, outcome: 'upstream-error' });
  });

  it('429 with no Retry-After: answers at once with what the account said', async () => {
    const waits: number[] = [];
    await start(CONFIG, { wait: async (ms) => void waits.push(ms) });
    zai.answer = (res) => {
      res.writeHead(429);
      res.end('limit');
    };
    const r = await chat(simple);
    expect(r.status).toBe(429);
    expect((await r.json()).error.message).toContain('limit');
    expect(zai.seen).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it("Z.ai's plan at its limit: the agent's error and pi's footer say which tier and account, and when Z.ai says it resets", async () => {
    const waits: number[] = [];
    await start(CONFIG, { wait: async (ms) => void waits.push(ms) });
    zai.answer = (res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: '1308', message: 'Usage limit reached for 5 hour. Your limit will reset at 2026-12-07 15:00:00' } }));
    };
    const r = await chat(simple);
    expect(r.status).toBe(429);
    const { error } = await r.json();
    expect(error.code).toBe('1308');
    expect(error.message).toContain('Standard');
    expect(error.message).toContain('2026-12-07 15:00:00');
    expect(r.headers.get('x-phantom-local-notice')).toContain('2026-12-07 15:00:00');
    expect(waits).toEqual([]);
    expect(gateway.seen).toHaveLength(0);
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'zai', status: 429, outcome: 'upstream-error', code: '1308' });
  });

  it('429 with a Retry-After longer than a minute: answers at once, keeps the header, and says how long', async () => {
    const waits: number[] = [];
    await start(CONFIG, { wait: async (ms) => void waits.push(ms) });
    zai.answer = (res) => {
      res.writeHead(429, { 'retry-after': '7200' });
      res.end();
    };
    const r = await chat(simple);
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('7200');
    expect((await r.json()).error.message).toContain('2 hours');
    expect(zai.seen).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('a throw inside the request handler answers 500 naming the error, and warns, instead of failing unseen', async () => {
    picker = async () => {
      throw new TypeError("Cannot read properties of undefined (reading 'role')");
    };
    await start();
    const r = await chat(simple);
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: { type: 'server_error', message: "phantom failed on this request (TypeError: Cannot read properties of undefined (reading 'role'))." } });
    expect(warnings).toContain("phantom failed on a request (TypeError: Cannot read properties of undefined (reading 'role')).");
    expect(warnings.join('\n')).not.toContain(PROMPT);
  });

  it('429 with Retry-After: waits that long, then the account answers', async () => {
    const waits: number[] = [];
    await start(CONFIG, { wait: async (ms) => void waits.push(ms) });
    let tries = 0;
    zai.answer = (res) => {
      tries += 1;
      if (tries === 1) {
        res.writeHead(429, { 'retry-after': '3' });
        res.end('limit');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c2', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
    };
    const r = await chat(simple);
    expect(r.status).toBe(200);
    expect(zai.seen).toHaveLength(2);
    expect(waits).toEqual([3000]);
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'zai', status: 200, outcome: 'ok' });
  });

  it('Retry-After retries the selected model', async () => {
    const waits: number[] = [];
    await start(CONFIG, { wait: async (ms) => void waits.push(ms) });
    let tries = 0;
    zai.answer = (res) => {
      tries += 1;
      if (tries === 1) {
        res.writeHead(429, { 'retry-after': '2' });
        res.end('limit');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c2', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
    };
    gateway.answer = (res) => {
      res.writeHead(503);
      res.end();
    };
    const r = await chat(simple);
    expect(r.status).toBe(200);
    expect(waits).toEqual([2000]);
    expect(zai.seen).toHaveLength(2);
    expect(gateway.seen).toHaveLength(0);
  });

  it('a hex Retry-After is not a number of seconds: no wait, passes through', async () => {
    const waits: number[] = [];
    await start(CONFIG, { wait: async (ms) => void waits.push(ms) });
    zai.answer = (res) => {
      res.writeHead(429, { 'retry-after': '0x3c' });
      res.end('limit');
    };
    const r = await chat(simple);
    expect(r.status).toBe(429);
    expect(zai.seen).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('429 with Retry-After every time: waits once, then passes the last one through', async () => {
    const waits: number[] = [];
    await start(CONFIG, { wait: async (ms) => void waits.push(ms) });
    zai.answer = (res) => {
      res.writeHead(429, { 'retry-after': '3' });
      res.end('limit');
    };
    const r = await chat(simple);
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('3');
    expect((await r.json()).error.message).toContain('3 seconds');
    expect(zai.seen).toHaveLength(2);
    expect(waits).toEqual([3000]);
  });

  it('a Retry-After over a minute is passed through without waiting', async () => {
    const waits: number[] = [];
    await start(CONFIG, { wait: async (ms) => void waits.push(ms) });
    zai.answer = (res) => {
      res.writeHead(429, { 'retry-after': '300' });
      res.end('limit');
    };
    const r = await chat(simple);
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('300');
    expect(zai.seen).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('the agent hangs up during the wait: the wait ends and there is no second try', async () => {
    const waits: number[] = [];
    await start(CONFIG, {
      wait: (ms, signal) =>
        new Promise<void>((resolve) => {
          waits.push(ms);
          signal.addEventListener('abort', () => resolve(), { once: true });
        }),
    });
    zai.answer = (res) => {
      res.writeHead(429, { 'retry-after': '30' });
      res.end('limit');
    };
    const hangUp = new AbortController();
    const sent = chat(simple, {}, hangUp.signal).catch(() => 'hung up');
    await vi.waitFor(() => expect(waits).toEqual([30_000]));
    hangUp.abort();
    await sent;
    await vi.waitFor(async () => expect(await saved()).toHaveLength(1));
    expect(zai.seen).toHaveLength(1);
    expect((await saved())[0]).toMatchObject({ outcome: 'client-closed', status: null });
  });

  describe('an account that is not reached names why', () => {
    const offline = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code}`), { code }) });

    function failUpstream(host: string, error: Error) {
      const redirecting = globalThis.fetch;
      globalThis.fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
        if (String(input).startsWith(`https://${host}/`)) throw error;
        return redirecting(input, init);
      }) as unknown as typeof fetch;
    }

    it("the network reason reaches the log, 502 response, and notice", async () => {
      await start();
      failUpstream('api.z.ai', offline('ENOTFOUND'));
      const r = await chat(simple);
      expect(r.status).toBe(502);
      expect((await r.json()).error.message).toBe('phantom could not reach account "zai" (ENOTFOUND).');
      expect(r.headers.get('x-phantom-local-notice')).toBe(
        "phantom: Standard (glm-5.4 on zai) couldn't be reached (ENOTFOUND).",
      );
      const [line] = await saved();
      expect(line).toMatchObject({ account: 'zai', code: 'ENOTFOUND', status: null, outcome: 'unreachable' });
      expect(gateway.seen).toHaveLength(0);
      expect(logs[0]).toContain('code=ENOTFOUND');
    });

    it.each([
      ['no cause at all', new TypeError('fetch failed')],
      ['a cause code that is not a plain token', offline('not a code: really')],
    ])('%s: the error name stands, and no code is logged', async (_name, error) => {
      await start();
      failUpstream('api.z.ai', error);
      const r = await chat(simple);
      expect(r.status).toBe(502);
      expect((await r.json()).error.message).toBe('phantom could not reach account "zai" (TypeError).');
      expect(r.headers.get('x-phantom-local-notice')).toBe("phantom: Standard (glm-5.4 on zai) couldn't be reached.");
      const [line] = await saved();
      expect(line.code).toBeUndefined();
      expect(line.because).toBeUndefined();
    });
  });
});

describe("local/server: an image no tier's model reads", () => {
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };

  it('the account gets a note in place of each new image, so the model says it could not look and answers from the text', async () => {
    await start(CONFIG, { targetReadsImages: async () => false });
    nextPick = { tier: 'standard', reason: 'router:auto' };
    const r = await chat(JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, image] }] }));
    expect(r.status).toBe(200);
    const sent = JSON.parse(zai.seen[0].body);
    expect(sent.model).toBe('glm-5.4');
    expect(sent.messages[0].content).toEqual([{ type: 'text', text: 'what is this' }, { type: 'text', text: expect.stringMatching(/models don't have vision/) }]);
    expect(zai.seen[0].body).not.toContain('base64');
    expect(r.headers.get('x-phantom-local-notice')).toBe("phantom: glm-5.4 on zai can't read images, so it was told it can't see your image and answered from your text.");
  });

  it('an image a model reads goes to the account as it came', async () => {
    await start(CONFIG, { targetReadsImages: async () => true });
    nextPick = { tier: 'standard', reason: 'image' };
    await chat(JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, image] }] }));
    expect(JSON.parse(zai.seen[0].body).messages[0].content[1]).toEqual(image);
  });
});

describe("local/server: what pi's footer shows for each answer", () => {
  it('a plain answer: a status line naming who answered, and no notice', async () => {
    await start();
    nextPick = { tier: 'frontier', reason: 'said-failed' };
    const r = await chat(simple);
    expect(r.headers.get('x-phantom-local-status')).toBe('phantom: Frontier, anthropic/claude-sonnet-5.5 on gw, you said it failed');
    expect(r.headers.get('x-phantom-local-notice')).toBeNull();
  });

  it("an account's error answer and phantom's own 502 both carry a notice", async () => {
    await start();
    zai.answer = (res) => {
      res.writeHead(500);
      res.end();
    };
    const piped = await chat(simple);
    expect(piped.headers.get('x-phantom-local-notice')).toBe('phantom: Standard (glm-5.4 on zai) answered 500.');

    await zai.close();
    const unreachable = await chat(simple);
    expect(unreachable.status).toBe(502);
    expect(unreachable.headers.get('x-phantom-local-notice')).toBe("phantom: Standard (glm-5.4 on zai) couldn't be reached (ECONNREFUSED).");
    zai = await startFake();
  });
});

describe('local/server: who may call it', () => {
  it('listens on 127.0.0.1 only', async () => {
    const s = await start();
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const port = Number(new URL(s.url).port);
    const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    if (lan) {
      const refused = await new Promise<boolean>((resolve) => {
        const socket = connect(port, lan);
        socket.once('connect', () => {
          socket.destroy();
          resolve(false);
        });
        socket.once('error', () => resolve(true));
      });
      expect(refused).toBe(true);
    }
  });

  it('refuses another Host (DNS rebinding) and any web page (Origin)', async () => {
    const s = await start();
    const raw = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port: new URL(s.url).port, path: '/v1/chat/completions', method: 'POST', headers: { authorization: `Bearer ${RUN_TOKEN}`, ...headers } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end(simple);
      });
    expect(await raw({ host: 'evil.example' })).toBe(403);
    expect(await raw({ host: `127.0.0.1:${new URL(s.url).port}`, origin: 'https://evil.example' })).toBe(403);
    expect(zai.seen).toHaveLength(0);
  });

  it('serves a request addressed to localhost:<port> as well as 127.0.0.1', async () => {
    const s = await start();
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: new URL(s.url).port, path: '/v1/chat/completions', method: 'POST', headers: { host: `localhost:${new URL(s.url).port}`, authorization: `Bearer ${RUN_TOKEN}` } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end(simple);
    });
    expect(status).toBe(200);
    expect(zai.seen).toHaveLength(1);
  });

  it("with a run's token, serves only requests that carry it, and the token reaches no log, account or answer", async () => {
    const token = 'planted-run-token-placeholder';
    await start(CONFIG, { token });
    const asked = (headers: Record<string, string>) => chat(simple, headers);
    const refused = await asked({ authorization: 'Bearer not-the-token' });
    expect(refused.status).toBe(401);
    expect(await refused.text()).not.toContain(token);
    expect((await realFetch(`${server!.url}/v1/chat/completions`, { method: 'POST', body: simple })).status).toBe(401);
    expect((await realFetch(`${server!.url}/v1/models`)).status).toBe(401);
    expect(zai.seen).toHaveLength(0);
    expect(await saved()).toEqual([]);

    const served = await asked({ authorization: `Bearer ${token}` });
    expect(served.status).toBe(200);
    expect(await served.text()).not.toContain(token);
    expect((await realFetch(`${server!.url}/v1/models`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect(zai.seen).toHaveLength(1);
    const file = requestLogPaths(env).current;
    await requests.idle();
    expect(JSON.stringify([logs, warnings, zai.seen, readFileSync(file, 'utf8')])).not.toContain(token);
  });

  it('answers 413 to a body over 32 MB, and sends nothing to any account', async () => {
    await start();
    const big = JSON.stringify({ model: 'phantom', messages: [{ role: 'user', content: 'x'.repeat(32 * 1024 * 1024) }] });
    const r = await chat(big);
    expect(r.status).toBe(413);
    expect((await r.json()).error.message).toMatch(/32 MB/);
    expect(zai.seen).toHaveLength(0);
    expect((await chat(simple)).status).toBe(200);
  });

  it('lists phantom as its model, refuses a body that is not JSON, and 404s anything else', async () => {
    await start();
    const models = await (await realFetch(`${server!.url}/v1/models`, { headers: { authorization: `Bearer ${RUN_TOKEN}` } })).json();
    expect(models.data.map((m: { id: string }) => m.id)).toEqual(['phantom']);
    expect((await chat('not json')).status).toBe(400);
    expect((await chat('[1]')).status).toBe(400);
    expect((await realFetch(`${server!.url}/v1/embeddings`, { method: 'POST', headers: { authorization: `Bearer ${RUN_TOKEN}` }, body: '{}' })).status).toBe(404);
  });
});

describe('local/server: never prints a key or the prompt', () => {
  it('logs, warnings and its own error answers hold neither, across success, refusal, failure, a broken stream and a hang-up', async () => {
    await start();
    const answers: string[] = [];
    const body = JSON.stringify({ model: 'phantom', messages: [{ role: 'user', content: PROMPT }] });
    answers.push(await (await chat(body)).text());
    zai.answer = (res) => {
      res.writeHead(403);
      res.end('{}');
    };
    answers.push(await (await chat(body)).text());
    await zai.close();
    await gateway.close();
    answers.push(await (await chat(body)).text());
    answers.push(await (await chat(`{"messages": "${PROMPT}" `)).text());
    gateway = await startFake();
    zai = await startFake();
    zai.answer = breaksMidStream;
    await chat(body)
      .then((r) => r.text())
      .catch(() => '');
    await vi.waitFor(() => expect(logs.length).toBe(4));
    await hangUpWhilePicking(body);
    await requests.idle();
    const file = readFileSync(requestLogPaths(env).current, 'utf8');
    expect(file.trim().split('\n')).toHaveLength(5);
    const printed = [...logs, ...warnings, ...answers.slice(1), file].join('\n');
    expect(logs.length).toBe(5);
    expect(printed).toMatch(/stream-failed/);
    expect(printed).toMatch(/client-closed/);
    for (const secret of [GATEWAY_KEY, ZAI_KEY, 'PLANTED-PROMPT-TEXT', 'whatever-the-agent-sends']) expect(printed).not.toContain(secret);
  });
});

describe('local/server: the request log', () => {
  const streamed = JSON.stringify({ model: 'x', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: PROMPT }] });

  it('an ok answer: one line with the tiers, account, model, outcome, timings and tokens, and its id in the answer header', async () => {
    await start();
    const r = await chat(JSON.stringify({ model: 'phantom', messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: PROMPT }] }));
    expect(r.status).toBe(200);
    const [line] = await saved();
    expect(line).toEqual({
      execution: expect.objectContaining({ version: 1, usageReported: true, via: 'zai', firstOutputMs: null }),
      v: 2,
      at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      id: expect.stringMatching(/^r_[0-9a-f]{8}$/),
      run: expect.stringMatching(/^run_[0-9a-f]{8}$/),
      phantom: VERSION,
      sensitivity: 'balanced',
      conversation: expect.stringMatching(/^c_[0-9a-f]{8}$/),
      messages: 2,
      stream: false,
      picked: 'standard',
      reason: 'router:auto',
      account: 'zai',
      model: 'glm-5.4',
      status: 200,
      outcome: 'ok',
      ms: { decide: expect.any(Number), first_byte: expect.any(Number), total: expect.any(Number) },
      tokens: { in: 12, out: 3 },
      signals: { messages: 2, user_turns: 1, tool_calls: 0, tool_errors_last_turn: 0, images: 0, tool_schemas: 0, tool_schema_bytes: 0, tokens_est: expect.any(Number) },
    });
    expect(line.ms.decide).toBeLessThanOrEqual(line.ms.first_byte!);
    expect(line.ms.first_byte).toBeLessThanOrEqual(line.ms.total);
    expect(r.headers.get('x-phantom-local-request-id')).toBe(line.id);
    expect(logs[0]).toMatch(new RegExp(` ms=${line.ms.total}$`));
  });

  it('v2 fields: one run id for every request this server answers, and the sensitivity it ran with', async () => {
    const sensitive = { ...CONFIG, sensitivity: 'strict' };
    await start(sensitive);
    nextPick = { tier: 'standard', reason: 'router:dimensions' };
    await (await chat(simple)).text();
    nextPick = { tier: 'frontier', reason: 'said-failed' };
    await (await chat(simple)).text();
    const [first, second] = await saved();
    expect(first).toMatchObject({ v: 2, sensitivity: 'strict', reason: 'router:dimensions' });
    expect(second).toMatchObject({ v: 2, sensitivity: 'strict', reason: 'said-failed' });
    expect(second.run).toBe(first.run);
    await server!.close();
    await start();
    await (await chat(simple)).text();
    const third = (await saved())[2];
    expect(third.run).not.toBe(first.run);
  });

  it('the same task keeps its conversation id; a new user message starts another', async () => {
    await start();
    const turn = (content: string) => JSON.stringify({ model: 'phantom', messages: [{ role: 'user', content }] });
    await chat(turn('first task'), { 'x-phantom-session': 's1' });
    await chat(turn('first task'), { 'x-phantom-session': 's1' });
    await chat(turn('second task'), { 'x-phantom-session': 's1' });
    await chat(JSON.stringify({ model: 'phantom', messages: [] }));
    const [a, b, c, none] = await saved();
    expect(a.conversation).toBe(b.conversation);
    expect(c.conversation).not.toBe(a.conversation);
    expect(none.conversation).toBeNull();
    expect(none.messages).toBe(0);
  });

  it('an ok stream: stream true, with the usage its last event carried', async () => {
    await start();
    zai.answer = (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n');
      res.end('data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":7}}\n\ndata: [DONE]\n\n');
    };
    const r = await chat(streamed);
    await r.text();
    const [line] = await saved();
    expect(line).toMatchObject({ stream: true, status: 200, outcome: 'ok', tokens: { in: 40, out: 7 } });
    expect(r.headers.get('x-phantom-local-request-id')).toBe(line.id);
  });

  it('a 401 from both accounts: upstream-error with its status, and no tokens', async () => {
    await start();
    for (const fake of [zai, gateway]) {
      fake.answer = (res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":{"message":"bad key"}}');
      };
    }
    const r = await chat(simple);
    await r.text();
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'gw', status: 401, outcome: 'upstream-error', tokens: null });
    expect(r.headers.get('x-phantom-local-request-id')).toBe(line.id);
  });

  it('no tier from PHANTOM: the line keeps the reason router:unavailable and says why, as a cause and never as text', async () => {
    await start();
    nextPick = { tier: 'standard', reason: 'router:unavailable', noTier: { cause: 'timed-out', sentence: 'PHANTOM did not answer POST /tier within 5 seconds. Check your connection and try again.' } };
    const r = await chat(simple);
    expect(r.headers.get('x-phantom-local-notice')).toBe('phantom: phantom got no tier from PHANTOM, so this request went to Standard. PHANTOM did not answer POST /tier within 5 seconds. Check your connection and try again.');
    const [line] = await saved();
    expect(line).toMatchObject({ picked: 'standard', reason: 'router:unavailable', because: 'timed-out', account: 'zai' });
  });

  it('an account that drops the stream: stream-failed, with the status it had sent', async () => {
    await start();
    zai.answer = breaksMidStream;
    await chat(streamed)
      .then((r) => r.text())
      .catch(() => '');
    await vi.waitFor(async () => expect(await saved()).toHaveLength(1));
    const [line] = await saved();
    expect(line).toMatchObject({ status: 200, outcome: 'stream-failed', tokens: null });
    expect(line.ms.first_byte).toEqual(expect.any(Number));
  });

  it('the agent hangs up while the picker decides: client-closed, no status and no first byte', async () => {
    await start();
    await hangUpWhilePicking(simple);
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'zai', model: 'glm-5.4', status: null, outcome: 'client-closed', tokens: null });
    expect(line.ms.first_byte).toBeNull();
  });

  it('the agent hangs up mid-answer: client-closed, with the status the account sent', async () => {
    await start();
    let upstream: ServerResponse | undefined;
    zai.answer = (res) => {
      upstream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n');
    };
    const hangUp = new AbortController();
    const r = await chat(streamed, {}, hangUp.signal);
    await r.body!.getReader().read();
    hangUp.abort();
    await vi.waitFor(async () => expect(await saved()).toHaveLength(1));
    upstream?.end();
    const [line] = await saved();
    expect(line).toMatchObject({ status: 200, outcome: 'client-closed' });
  });

  it('the agent hangs up right after [DONE], before the account closes its connection: ok, with the tokens', async () => {
    await start();
    let upstream: ServerResponse | undefined;
    zai.answer = (res) => {
      upstream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":7}}\n\ndata: [DONE]\n\n');
    };
    const hangUp = new AbortController();
    const r = await chat(streamed, {}, hangUp.signal);
    const reader = r.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('data: [DONE]')) text += decoder.decode((await reader.read()).value, { stream: true });
    hangUp.abort();
    await vi.waitFor(async () => expect(await saved()).toHaveLength(1));
    upstream?.end();
    const [line] = await saved();
    expect(line).toMatchObject({ status: 200, outcome: 'ok', tokens: { in: 40, out: 7 } });
  });

  it("an account that can't be reached: unreachable, with no status or first byte", async () => {
    await start();
    await zai.close();
    await gateway.close();
    await (await chat(simple)).text();
    const [line] = await saved();
    expect(line).toMatchObject({ account: 'zai', status: null, outcome: 'unreachable', tokens: null });
    expect(line.ms.first_byte).toBeNull();
    gateway = await startFake();
    zai = await startFake();
  });

  it('a log that cannot be written never breaks a request, and says so once', async () => {
    mkdirSync(stateDir(env), { recursive: true });
    writeFileSync(path.join(stateDir(env), 'local'), '');
    await start();
    expect((await chat(simple)).status).toBe(200);
    expect((await chat(simple)).status).toBe(200);
    await requests.idle();
    expect(warnings.filter((w) => /request log/.test(w))).toHaveLength(1);
  });

  it('the file is mode 600', async () => {
    await start();
    await (await chat(simple)).text();
    await saved();
    expect(statSync(requestLogPaths(env).current).mode & 0o777).toBe(0o600);
  });
});

describe('local/server: traces (the full prompt and answer)', () => {
  let traces: TraceLog;
  const startTracing = (config: object = CONFIG, extra: Partial<LocalServerOptions> = {}) => {
    traces = traceLog({ env, warn: (line) => warnings.push(line) });
    return start(config, { trace: traces.write, ...extra });
  };
  const traced = async () => {
    await traces.idle();
    const folder = tracesFolder(env);
    if (!existsSync(folder)) return [];
    return readdirSync(folder).sort().flatMap((file) => readFileSync(path.join(folder, file), 'utf8').trim().split('\n').map((line) => JSON.parse(line)));
  };

  const toolTurn = (stream: boolean) => `{"model":"phantom","stream":${stream},${stream ? '"stream_options":{"include_usage":true},' : ''}
    "messages":[{"role":"system","content":"You are pi."},{"role":"user","content":"${PROMPT}"},
      {"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"bash","arguments":"{\\"cmd\\":\\"ls\\"}"}}]},
      {"role":"tool","tool_call_id":"call_1","content":"a.txt\\n"}],
    "tools":[{"type":"function","function":{"name":"bash","parameters":{"type":"object","properties":{"cmd":{"type":"string"}}}}}],
    "tool_choice":"auto","reasoning_effort":"high","x_unknown":{"keep":"\\u00e9"}}`;

  const ANSWER = {
    reasoning: 'The file is there; read it next.',
    text: 'Reading a.txt.',
    tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'bash', arguments: '{"cmd":"cat a.txt"}' } }],
    usage: { prompt_tokens: 40, completion_tokens: 7, total_tokens: 47 },
  };

  it('a streamed answer: the trace holds the body pi sent and the answer pi received, reasoning and tool call included', async () => {
    await startTracing();
    const chunks = [
      'data: {"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"The file is there; "}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"read it next."}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"content":"Reading "}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"content":"a.txt."}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_2","type":"function","function":{"name":"bash","arguments":"{\\"cmd\\":"}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"cat a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":7,"total_tokens":47}}\n\n',
      'data: [DONE]\n\n',
    ];
    zai.answer = (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const c of chunks) res.write(c);
      res.end();
    };
    const sent = toolTurn(true);
    const r = await chat(sent);
    expect(await r.text()).toBe(chunks.join(''));
    const [trace] = await traced();
    expect(trace.request).toEqual(JSON.parse(sent));
    expect(trace.answer).toEqual({
      account: 'zai', model: 'glm-5.4', status: 200, outcome: 'ok',
      text: ANSWER.text, reasoning: ANSWER.reasoning, tool_calls: ANSWER.tool_calls, finish_reason: 'tool_calls', usage: ANSWER.usage,
      ms: expect.objectContaining({ total: expect.any(Number) }),
    });
    const [line] = await saved();
    expect(trace).toMatchObject({ v: 2, id: line.id, run: line.run, conversation: line.conversation, at: line.at, decision: { picked: 'standard', reason: 'router:auto' } });
    expect(trace.tiers).toEqual(CONFIG.tiers);
  });

  it('a whole (non-streamed) answer: the trace holds the body pi sent and the message pi received', async () => {
    await startTracing();
    const completion = {
      id: 'c9', object: 'chat.completion', model: 'glm-5.4',
      choices: [{ index: 0, message: { role: 'assistant', content: ANSWER.text, reasoning_content: ANSWER.reasoning, tool_calls: ANSWER.tool_calls }, finish_reason: 'tool_calls' }],
      usage: ANSWER.usage,
    };
    zai.answer = (res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(completion));
    };
    const sent = toolTurn(false);
    const got = await (await chat(sent)).json();
    const [trace] = await traced();
    expect(trace.request).toEqual(JSON.parse(sent));
    const message = got.choices[0].message;
    expect(trace.answer).toMatchObject({ text: message.content, reasoning: message.reasoning_content, tool_calls: message.tool_calls, finish_reason: got.choices[0].finish_reason, usage: got.usage });
  });

  it('a stream that breaks: whatever arrived, with the outcome; an error status: the body the agent got', async () => {
    await startTracing();
    zai.answer = breaksMidStream;
    await chat(toolTurn(true))
      .then((r) => r.text())
      .catch(() => '');
    await vi.waitFor(async () => expect(await traced()).toHaveLength(1));
    zai.answer = (res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"slow down"}}');
    };
    await (await chat(simple)).text();
    const [broken, limited] = await traced();
    expect(broken.answer).toMatchObject({ outcome: 'stream-failed', text: 'Hel', finish_reason: null });
    expect(limited.answer).toMatchObject({ outcome: 'upstream-error', status: 429, text: null });
    expect(JSON.parse(limited.answer.raw).error.message).toContain('slow down');
  });

  it('holds no header, key or token: not the accounts\' keys, the run token or the agent\'s own key', async () => {
    const token = 'planted-run-token-placeholder';
    await startTracing(CONFIG, { token });
    await (await chat(toolTurn(false), { authorization: `Bearer ${token}`, 'x-api-key': 'planted-agent-key', 'x-claude-code-session-id': 'planted-session' })).text();
    const [trace] = await traced();
    expect(trace.request.messages[1].content).toBe(PROMPT);
    const file = readdirSync(tracesFolder(env)).map((f) => readFileSync(path.join(tracesFolder(env), f), 'utf8')).join('');
    for (const secret of [token, GATEWAY_KEY, ZAI_KEY, 'planted-agent-key', 'planted-session', 'authorization']) expect(file).not.toContain(secret);
  });

  it('without a trace log nothing is kept: no traces folder', async () => {
    await start();
    await (await chat(toolTurn(false))).text();
    await saved();
    expect(existsSync(tracesFolder(env))).toBe(false);
  });

  it('a trace that cannot be saved never breaks the answer, and says so once', async () => {
    mkdirSync(path.join(stateDir(env), 'local'), { recursive: true });
    writeFileSync(tracesFolder(env), '');
    await startTracing();
    expect((await chat(simple)).status).toBe(200);
    expect((await chat(simple)).status).toBe(200);
    await traces.idle();
    expect(warnings.filter((w) => /trace/.test(w))).toHaveLength(1);
  });
});
