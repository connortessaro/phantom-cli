import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { tenv, cli, cleanDirs } from '../helpers/env.ts';
import { startFakeOpenAI, routeFetch, signIn, PLAN_CATALOG, type FakeOpenAI } from '../helpers/fake-openai.ts';
import { startProxy, type AgentProxy } from '../../src/agents/proxy.mts';
import { runToken } from '../../src/core/loopback.mts';
import { currentSession } from '../../src/chatgpt/session.mts';
import { run } from '../../src/cli/run.mts';
import { saveLoginKey as saveApiKey } from '../helpers/old-keys.ts';

const agent = vi.hoisted(() => ({ behave: undefined as undefined | ((env: Record<string, string | undefined>, args: string[]) => Promise<void>) }));
vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  const spawn = vi.fn((_bin: string, args: string[], opts: { env: Record<string, string | undefined> }) => {
    const child = new EventEmitter();
    setImmediate(async () => {
      await agent.behave?.(opts.env, args);
      child.emit('exit', 0, null);
    });
    return child;
  });
  return { ...orig, spawn, default: { ...orig, spawn } };
});

const realFetch = globalThis.fetch;
const TOKEN = runToken();
const PHANTOM_KEY = 'sk-phantom-real-key-0123456789';

const execCommand = { type: 'function', name: 'exec_command', description: 'Runs a command.', strict: false, parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } };
const applyPatch = { type: 'custom', name: 'apply_patch', description: 'Edits files.', format: { type: 'grammar', syntax: 'lark', definition: 'start: "x"' } };
const multiAgent = { type: 'namespace', name: 'multi_agent_v1', description: 'Child agents.', tools: [{ type: 'function', name: 'wait_agent', description: 'Waits.', strict: false, parameters: { type: 'object', properties: {} } }] };
const webSearch = { type: 'web_search', external_web_access: false };

const ranExec = { type: 'function_call', status: 'completed', id: 'fc_1', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: 'call_1' };
const execOutput = { type: 'function_call_output', id: 'fco_1', call_id: 'call_1', output: 'README.md' };

const codexBody = (model: string) => ({
  model,
  instructions: 'You are Codex.',
  input: [
    { type: 'message', role: 'system', content: 'be brief' },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    ranExec,
    execOutput,
  ],
  tools: [execCommand, applyPatch, multiAgent, webSearch],
  stream: false,
  store: true,
  background: false, conversation: 'c', max_output_tokens: 10, max_tool_calls: 3, metadata: { a: 1 }, moderation: 'auto', multi_agent: false,
  prompt: { id: 'p' }, prompt_cache_retention: '24h', safety_identifier: 's', temperature: 0.2, top_logprobs: 0, top_p: 1, truncation: 'auto',
  user: 'u', previous_response_id: 'resp_1',
});

const PHANTOM_CATALOG = { models: [{ slug: 'phantom', display_name: 'phantom', base_instructions: 'You are a coding agent.', context_window: 1048576 }] };

describe('chatgpt plan in the codex proxy', () => {
  let fake: FakeOpenAI;
  let phantomCatalog: { status: number; body: unknown };
  let proxy: AgentProxy | undefined;
  let toPhantom: Array<{ url: string; init: RequestInit }>;
  let skipped: string[];
  beforeEach(async () => {
    skipped = [];
    fake = await startFakeOpenAI();
    toPhantom = [];
    phantomCatalog = { status: 200, body: PHANTOM_CATALOG };
    routeFetch(fake, realFetch, (url, init) => {
      toPhantom.push({ url, init });
      if (new URL(url).pathname.endsWith('/v1/models')) return new Response(JSON.stringify(phantomCatalog.body), { status: phantomCatalog.status, headers: { 'content-type': 'application/json' } });
      if (url.endsWith('/key/balance')) return new Response(JSON.stringify({ credit_spent_usd: 0, credit_balance_usd: 5 }), { headers: { 'content-type': 'application/json' } });
      return new Response('data: from phantom\n\n', { headers: { 'content-type': 'text/event-stream' } });
    });
  });
  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
    globalThis.fetch = realFetch;
    agent.behave = undefined;
    await fake.close();
    cleanDirs();
  });

  const start = async (env: Record<string, string | undefined>) =>
    (proxy = await startProxy({ upstream: 'https://phantom.test/codex', auth: { kind: 'key', apiKey: PHANTOM_KEY }, token: TOKEN, chatgpt: () => currentSession(env), onPlanSkipped: (why) => void skipped.push(why) }));
  const post = (path: string, body: unknown) =>
    realFetch(`${proxy!.url}${path}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const phantomBodies = () => toPhantom.filter((c) => c.init.body).map((c) => JSON.parse(new TextDecoder().decode(c.init.body as Uint8Array)));
  const catalog = async () => {
    const r = await realFetch(`${proxy!.url}/v1/models?client_version=0.172.0`, { headers: { authorization: `Bearer ${TOKEN}` } });
    return { status: r.status, body: await r.json() };
  };
  const planListCalls = () => fake.seen.filter((s) => s.path === '/v1/models');

  it('signed in, the catalog Codex fetches also lists each plan model as openai/<slug>, with the plan\'s own metadata', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    await start(env);
    fake.behave.models = { status: 200, body: PLAN_CATALOG };
    const [sol, review] = PLAN_CATALOG.models;
    const expected = {
      models: [
        ...PHANTOM_CATALOG.models,
        { ...sol, slug: 'openai/gpt-6.1-sol', tool_mode: null, use_responses_lite: false, availability_nux: null, upgrade: null },
        { ...review, slug: 'openai/codex-auto-review', upgrade: null },
      ],
    };
    expect(await catalog()).toEqual({ status: 200, body: expected });
    expect(planListCalls()[0].headers.authorization).toBe(`Bearer ${fake.issued.access[0]}`);
    expect(await catalog()).toEqual({ status: 200, body: expected });
    expect(planListCalls()).toHaveLength(1);
    expect(toPhantom.map((c) => c.url)).toEqual(['https://phantom.test/codex/v1/models?client_version=0.172.0', 'https://phantom.test/codex/v1/models?client_version=0.172.0']);
    for (const c of toPhantom) expect((c.init.headers as Record<string, string>).authorization).toBe(`Bearer ${PHANTOM_KEY}`);
  });

  it('signed out, or when the plan\'s list fails, the catalog is Phantom AI\'s as it was', async () => {
    const env = tenv();
    await start(env);
    expect(await catalog()).toEqual({ status: 200, body: PHANTOM_CATALOG });
    expect(planListCalls()).toEqual([]);

    await signIn(env, fake, realFetch);
    fake.behave.models = { status: 500, body: { error: { message: 'down' } } };
    expect(await catalog()).toEqual({ status: 200, body: PHANTOM_CATALOG });
    fake.behave.models = { status: 200, body: { data: [] } };
    expect(await catalog()).toEqual({ status: 200, body: PHANTOM_CATALOG });

    fake.behave.models = { status: 200, body: PLAN_CATALOG };
    expect((await catalog()).body.models.map((m: { slug: string }) => m.slug)).toEqual(['phantom', 'openai/gpt-6.1-sol', 'openai/codex-auto-review']);

    phantomCatalog = { status: 503, body: { error: { message: 'catalog down' } } };
    expect(await catalog()).toEqual({ status: 503, body: { error: { message: 'catalog down' } } });
    expect(skipped).toEqual([]);
  });

  it('drops the catalog version OpenAI names on plan answers, so Codex does not fetch its catalog again after each one', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    await start(env);
    const r = await post('/v1/responses', codexBody('openai/gpt-6.1-sol'));
    await r.text();
    expect(r.status).toBe(200);
    expect(r.headers.get('x-models-etag')).toBeNull();
  });

  it('sends an openai/ model to OpenAI on the plan token, cut down to what the plan takes, and streams the answer back', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    await start(env);
    const r = await post('/v1/responses', codexBody('openai/gpt-6.1-sol'));
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('Hello from the plan');
    const sent = fake.seen.find((s) => s.path === '/v1/responses')!;
    expect(sent.headers.authorization).toBe(`Bearer ${fake.issued.access[0]}`);
    expect(sent.json).toEqual({
      model: 'gpt-6.1-sol',
      instructions: 'You are Codex.',
      input: [
        { type: 'message', role: 'developer', content: 'be brief' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
        { ...ranExec, namespace: 'codex' },
        execOutput,
      ],
      tools: [{ type: 'namespace', name: 'codex', description: expect.any(String), tools: [execCommand, applyPatch] }, multiAgent, webSearch],
      stream: true,
      store: false,
    });
    expect(toPhantom).toEqual([]);
    expect(proxy!.direct).toBe(1);
    expect(proxy!.forwarded).toBe(0);
  });

  it('takes the namespace off the tool calls the plan streams back, so Codex sees the names it sent', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    const call = { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'exec_command', namespace: 'codex', arguments: '{"cmd":"ls"}', status: 'completed' };
    const patch = { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_3', name: 'apply_patch', namespace: 'codex', input: '*** Begin Patch', status: 'completed' };
    const wait = { type: 'function_call', id: 'fc_3', call_id: 'call_4', name: 'wait_agent', namespace: 'multi_agent_v1', arguments: '{}', status: 'completed' };
    fake.behave.events = [
      ': keep-alive\n\n',
      { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_2', delta: '{"cmd":"ls"}' },
      { type: 'response.output_item.done', output_index: 0, item: call },
      { type: 'response.output_item.done', output_index: 1, item: patch },
      { type: 'response.output_item.done', output_index: 2, item: wait },
      { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [call, patch, wait] } },
      'data: [DONE]\n\n',
    ];
    await start(env);
    const r = await post('/v1/responses', codexBody('openai/gpt-6.1-sol'));
    const raw = (await r.text()).split('\n\n').filter(Boolean);
    expect(raw[0]).toBe(': keep-alive');
    expect(raw.at(-1)).toBe('data: [DONE]');
    const events = raw.slice(1, -1).map((e) => JSON.parse(e.slice(e.indexOf('data: ') + 6)));
    const { namespace: _a, ...plainCall } = call;
    const { namespace: _b, ...plainPatch } = patch;
    expect(events).toEqual([
      { type: 'response.output_item.added', output_index: 0, item: { ...plainCall, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_2', delta: '{"cmd":"ls"}' },
      { type: 'response.output_item.done', output_index: 0, item: plainCall },
      { type: 'response.output_item.done', output_index: 1, item: plainPatch },
      { type: 'response.output_item.done', output_index: 2, item: wait },
      { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [plainCall, plainPatch, wait] } },
    ]);
    expect(proxy!.direct).toBe(1);
    expect(toPhantom).toEqual([]);
  });

  it('other models, other paths, and every request when signed out go to Phantom AI as before', async () => {
    const env = tenv();
    await start(env);
    await post('/v1/responses', codexBody('openai/gpt-6.1-sol'));
    await signIn(env, fake, realFetch);
    await post('/v1/responses', codexBody('phantom'));
    await post('/v1/responses', codexBody('anthropic/claude-sonnet-5.5'));
    await post('/v1/chat/completions', { model: 'openai/gpt-6.1-sol', messages: [] });
    expect(phantomBodies().map((b) => b.model)).toEqual(['openai/gpt-6.1-sol', 'phantom', 'anthropic/claude-sonnet-5.5', 'openai/gpt-6.1-sol']);
    expect(phantomBodies()[1]).toEqual(codexBody('phantom'));
    for (const c of toPhantom) expect((c.init.headers as Record<string, string>).authorization).toBe(`Bearer ${PHANTOM_KEY}`);
    expect(fake.seen.filter((s) => s.path === '/v1/responses')).toEqual([]);
    expect(skipped).toEqual([]);
  });

  it('when OpenAI refuses for the usage limit, Phantom AI serves the request and the plan rests for the run, with one note', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    fake.behave.responses = { status: 429, body: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } }, requestId: 'req_123' };
    await start(env);
    const first = await post('/v1/responses', codexBody('openai/gpt-6.1-sol'));
    expect(await first.text()).toBe('data: from phantom\n\n');
    await post('/v1/responses', codexBody('openai/gpt-6.1-sol'));
    expect(fake.seen.filter((s) => s.path === '/v1/responses')).toHaveLength(1);
    expect(phantomBodies()).toEqual([codexBody('openai/gpt-6.1-sol'), codexBody('openai/gpt-6.1-sol')]);
    expect(skipped).toEqual(['OpenAI answered 429 subscription_sharing_usage_limit_exceeded (request req_123); manage usage at https://chatgpt.com/settings/usage']);
  });

  it('a request the plan cannot take (400) goes to Phantom AI, and the next one tries the plan again', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    fake.behave.responses = { status: 400, body: { error: { code: 'subscription_sharing_unsupported_capability', param: 'tools' } } };
    await start(env);
    await post('/v1/responses', codexBody('openai/gpt-6.1-sol'));
    await post('/v1/responses', codexBody('openai/gpt-6.1-sol'));
    expect(fake.seen.filter((s) => s.path === '/v1/responses')).toHaveLength(2);
    expect(skipped).toEqual(['OpenAI answered 400 subscription_sharing_unsupported_capability']);
  });

  it('a body that is not JSON, or OpenAI out of reach, sends the request to Phantom AI', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    await start(env);
    await realFetch(`${proxy!.url}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: 'not json' });
    await fake.close();
    await post('/v1/responses', codexBody('openai/gpt-6.1-sol'));
    expect(toPhantom).toHaveLength(2);
    expect(skipped).toEqual(['could not reach api.openai.com']);
  });

  it('a sign-in whose refresh fails sends the request to Phantom AI and says to sign in again', async () => {
    const env = tenv();
    fake.behave.expiresIn = 60;
    await signIn(env, fake, realFetch);
    fake.behave.refreshError = 'refresh_token_expired';
    await start(env);
    await post('/v1/responses', codexBody('openai/gpt-6.1-sol'));
    expect(phantomBodies()).toHaveLength(1);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toContain('phantom settings chatgpt login');
  });

  it('phantom codex: when the plan hits its limit, says so on stderr while Codex still runs, before Phantom credit pays for more', async () => {
    const env = tenv();
    saveApiKey(env, PHANTOM_KEY);
    await signIn(env, fake, realFetch);
    fake.behave.responses = { status: 429, body: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } }, requestId: 'req_9' };
    const stderr: string[] = [];
    let whileRunning = '';
    agent.behave = async (childEnv) => {
      await realFetch(`${childEnv.OPENAI_BASE_URL!}/responses`, { method: 'POST', headers: { authorization: `Bearer ${childEnv.PHANTOM_AGENT_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(codexBody('openai/gpt-6.1-sol')) }).then((r) => r.text());
      whileRunning = stderr.join('');
    };
    expect(await run(['codex'], env, { stdout: () => {}, stderr: (s) => void stderr.push(s), isTTY: false })).toBe(0);
    const line = 'phantom: skipped the ChatGPT plan, so Phantom AI serves this request on your Phantom credit: OpenAI answered 429 subscription_sharing_usage_limit_exceeded (request req_9); manage usage at https://chatgpt.com/settings/usage.\n';
    expect(whileRunning).toContain(line);
    expect(stderr.filter((s) => s === line)).toHaveLength(1);
  });

  it('phantom codex: the plan serves openai/ models, Phantom the rest, no ChatGPT token reaches Phantom AI or the output', async () => {
    const env = tenv();
    saveApiKey(env, PHANTOM_KEY);
    await signIn(env, fake, realFetch);
    let agentEnv: Record<string, string | undefined> = {};
    agent.behave = async (childEnv) => {
      agentEnv = childEnv;
      const base = childEnv.OPENAI_BASE_URL!;
      const call = (model: string) => realFetch(`${base}/responses`, { method: 'POST', headers: { authorization: `Bearer ${childEnv.PHANTOM_AGENT_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(codexBody(model)) }).then((r) => r.text());
      await call('openai/gpt-6.1-sol');
      await call('phantom');
    };
    const r = await cli(['codex'], env);
    expect(r.code).toBe(0);
    expect(r.err).toContain('Using ChatGPT plan for openai/ models');
    expect(r.err).toContain('1 request to Phantom AI and 1 on your ChatGPT plan');
    const secrets = [...fake.issued.access, ...fake.issued.refresh];
    const phantomTraffic = JSON.stringify(toPhantom.map((c) => ({ url: c.url, headers: c.init.headers, body: c.init.body ? new TextDecoder().decode(c.init.body as Uint8Array) : '' })));
    for (const t of secrets) {
      expect(phantomTraffic).not.toContain(t);
      expect(r.out + r.err).not.toContain(t);
      expect(JSON.stringify(agentEnv)).not.toContain(t);
    }
  });
});
