import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { tenv, cli, cleanDirs } from '../helpers/env.ts';
import { startFakeOpenAI, routeFetch, signIn, type FakeOpenAI } from '../helpers/fake-openai.ts';
import { chatgptPlanModels, gatewayModels, imageReaderFor, listModels, readsImages } from '../../src/local/models.mts';
import { localConfigPath } from '../../src/local/config.mts';
import { GATEWAY_LIST } from '../helpers/gateway-models.ts';
import { makePrivateFolder, stateDir } from '../../src/core/state.mts';
import { ZAI_PLAN, modelsDevCatalog, modelsDevModel, modelsDevProvider, saveCatalog } from '../helpers/catalog.ts';

const realFetch = globalThis.fetch;
const GATEWAY_KEY = 'planted-gateway-placeholder';
const GATEWAY_HOST = 'https://ai-gateway.vercel.sh';


let fake: FakeOpenAI;
let gatewayCalls: Array<{ url: string; headers: Record<string, string> }>;
let gatewayAnswer: () => Response;

beforeEach(async () => {
  fake = await startFakeOpenAI();
  gatewayCalls = [];
  gatewayAnswer = () => new Response(JSON.stringify(GATEWAY_LIST), { headers: { 'content-type': 'application/json' } });
  routeFetch(fake, realFetch, (url, init) => {
    if (url.endsWith('/v1/models')) {
      gatewayCalls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
      return gatewayAnswer();
    }
    throw new Error(`unexpected fetch ${url}`);
  });
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await fake.close();
  cleanDirs();
});

describe('local/models: one list per account kind', () => {
  it("gateway: the Gateway's chat models in its order, each with its name; other types are kept hidden, for checking an id only", async () => {
    const models = await gatewayModels(GATEWAY_HOST, GATEWAY_KEY);
    expect(models).toEqual([
      { id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek/deepseek-v4.1-flash-1017-fast', name: 'DeepSeek V4.1 Flash Fast' },
      { id: 'anthropic/claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
      { id: 'anthropic/claude-sonnet-5.5-batch', name: 'Claude Sonnet 5.5 Batch' },
      { id: 'openai/text-embedding-9', name: 'Embedding', hidden: true },
    ]);
    expect(gatewayCalls[0].headers.authorization).toBe(`Bearer ${GATEWAY_KEY}`);
  });

  it('gateway: a failed answer throws a sentence with the status and no key', async () => {
    gatewayAnswer = () => new Response('{"error":{"message":"bad"}}', { status: 401 });
    await expect(gatewayModels(GATEWAY_HOST, GATEWAY_KEY)).rejects.toThrow(/Gateway answered 401/);
    await gatewayModels(GATEWAY_HOST, GATEWAY_KEY).catch((err: Error) => expect(err.message).not.toContain(GATEWAY_KEY));
  });

  it('chatgpt-plan: GET /v1/models on the sign-in token, the models marked "list" in the server\'s order, with display names', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    const models = await chatgptPlanModels(fake.issued.access.at(-1)!);
    expect(models).toEqual([
      { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
      { id: 'gpt-6.1-sol-mini', name: 'GPT-6.1 Sol mini' },
      { id: 'gpt-internal-eval', name: 'Internal', hidden: true },
    ]);
    const call = fake.seen.find((s) => s.path === '/v1/models')!;
    expect(call.headers.authorization).toBe(`Bearer ${fake.issued.access.at(-1)}`);
  });

  it('chatgpt-plan: a refused token throws with the status and code, never the token', async () => {
    await expect(chatgptPlanModels('at_not_issued')).rejects.toThrow(/OpenAI answered 401 subscription_sharing_invalid_user/);
  });

  it("gateway: the key goes only to the address the account's key is pinned to, and with no pin the list is read without it", async () => {
    const env = tenv({ AI_GATEWAY_API_KEY: GATEWAY_KEY });
    const signIn = { from: 'env' as const, name: 'AI_GATEWAY_API_KEY' };
    await listModels('gw', { provider: 'vercel', signIn, host: 'https://gateway.example' }, env);
    await listModels('gw', { provider: 'vercel', signIn, host: null }, env);
    expect(gatewayCalls).toEqual([
      { url: 'https://gateway.example/v1/models', headers: { authorization: `Bearer ${GATEWAY_KEY}` } },
      { url: 'https://ai-gateway.vercel.sh/v1/models', headers: {} },
    ]);
  });

  it('listModels never throws: a network failure becomes a sentence', async () => {
    gatewayAnswer = () => {
      throw new TypeError('fetch failed');
    };
    expect(await listModels('gw', { provider: 'vercel', signIn: { from: 'env', name: 'AI_GATEWAY_API_KEY' }, host: GATEWAY_HOST }, tenv())).toEqual({ account: 'gw', kind: 'vercel', error: 'could not reach the Vercel AI Gateway' });
  });
});

function writeConfig(env: Record<string, string | undefined>) {
  makePrivateFolder(env, stateDir(env));
  writeFileSync(
    localConfigPath(env),
    JSON.stringify({
      accounts: { gw: { kind: 'gateway', keyEnv: 'AI_GATEWAY_API_KEY' }, zai: { kind: 'zai-coding-plan', keyEnv: 'ZAI_API_KEY' }, chatgpt: { kind: 'chatgpt-plan' } },
      tiers: { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' } },
    }),
  );
}

describe('local/models: a catalog provider', () => {
  it("lists the provider's catalog models, with those that don't speak Chat Completions hidden", async () => {
    const env = tenv();
    const responsesOnly = { api: { responses: { base_url: 'https://api.deepseek.com' } }, recommended_api: 'responses' };
    saveCatalog(env, modelsDevCatalog(modelsDevProvider('deepseek', [modelsDevModel('deepseek-v4-flash'), modelsDevModel('deepseek-reasoner-only', responsesOnly)])));
    const list = await listModels('deepseek', { provider: 'deepseek', signIn: { from: 'saved' }, host: null }, env);
    expect(list).toMatchObject({ account: 'deepseek', kind: 'deepseek', source: 'catalog' });
    expect('models' in list && list.models.map((m) => [m.id, m.hidden ?? false])).toEqual([
      ['deepseek-v4-flash', false],
      ['deepseek-reasoner-only', true],
    ]);
  });
});

describe('local/models: which models read images', () => {
  it("gateway, for a model models.dev's catalog lacks: the Gateway's vision tag says, and a model without tags is unknown", async () => {
    gatewayAnswer = () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'a/sees', type: 'language', tags: ['tool-use', 'vision'] },
            { id: 'a/blind', type: 'language', tags: ['tool-use'] },
            { id: 'a/untagged', type: 'language' },
          ],
        }),
      );
    expect(await gatewayModels(GATEWAY_HOST)).toEqual([
      { id: 'a/sees', images: true },
      { id: 'a/blind', images: false },
      { id: 'a/untagged' },
    ]);
    const gateway = { provider: 'vercel', signIn: { from: 'env' as const, name: 'AI_GATEWAY_API_KEY' }, host: GATEWAY_HOST };
    expect(await readsImages('gw', gateway, 'a/sees', tenv())).toBe(true);
    expect(await readsImages('gw', gateway, 'a/blind', tenv())).toBe(false);
    expect(await readsImages('gw', gateway, 'a/untagged', tenv())).toBe('unknown');
    expect(await readsImages('gw', gateway, 'a/not-listed', tenv())).toBe('unknown');
    gatewayAnswer = () => new Response('{}', { status: 500 });
    expect(await readsImages('gw', gateway, 'a/sees', tenv())).toBe('unknown');
  });

  it('a lookup is kept once it gives an answer; a failed one is tried again on the next image', async () => {
    gatewayAnswer = () => new Response('{}', { status: 500 });
    const read = imageReaderFor({ gw: { provider: 'vercel', signIn: { from: 'env', name: 'AI_GATEWAY_API_KEY' }, host: GATEWAY_HOST } }, tenv());
    const target = { account: 'gw', model: 'a/sees' };
    expect(await read(target)).toBe('unknown');
    gatewayAnswer = () => new Response(JSON.stringify({ data: [{ id: 'a/sees', type: 'language', tags: ['vision'] }] }));
    expect(await read(target)).toBe(true);
    gatewayAnswer = () => new Response('{}', { status: 500 });
    expect(await read(target)).toBe(true);
    expect(gatewayCalls).toHaveLength(2);
    expect(await read({ account: 'missing', model: 'x' })).toBe('unknown');
  });
});

describe('phantom settings models', () => {
  it("--json: each configured account's models, where the list came from, and why one has none", async () => {
    const env = tenv({ AI_GATEWAY_API_KEY: GATEWAY_KEY, ZAI_API_KEY: 'zai_planted_99' });
    writeConfig(env);
    saveCatalog(env, modelsDevCatalog(ZAI_PLAN));
    const r = await cli(['settings', 'models', '--json'], env);
    expect(r.code).toBe(0);
    const { accounts } = r.json();
    expect(accounts.map((a: { account: string }) => a.account)).toEqual(['gw', 'zai', 'chatgpt']);
    expect(accounts[0]).toMatchObject({ account: 'gw', kind: 'vercel', source: 'live' });
    expect(accounts[0].models.map((m: { id: string }) => m.id)).toEqual(GATEWAY_LIST.data.filter((m) => m.type === 'language').map((m) => m.id));
    expect(accounts[1]).toMatchObject({ account: 'zai', kind: 'zai-coding-plan', source: 'catalog', models: [{ id: 'glm-5.4' }, { id: 'glm-5.3' }, { id: 'glm-5.3-flash' }] });
    expect(accounts[2]).toEqual({ account: 'chatgpt', kind: 'openai-chatgpt', error: expect.stringMatching(/Not signed in with ChatGPT\. Run phantom settings chatgpt login/) });
    expect(r.out + r.err).not.toContain(GATEWAY_KEY);
  });

  it('one account by name, signed in: the plan\'s models, as a list a person reads', async () => {
    const env = tenv();
    writeConfig(env);
    await signIn(env, fake, realFetch);
    const r = await cli(['settings', 'models', 'chatgpt', '--table'], env);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/chatgpt \(ChatGPT plan\): 2 models/);
    expect(r.out).toMatch(/gpt-6\.1-sol\s+GPT-6\.1 Sol\n/);
    expect(r.out).not.toContain('gpt-internal-eval');
    for (const token of [...fake.issued.access, ...fake.issued.refresh]) expect(r.out + r.err).not.toContain(token);
  });

  it("the Gateway's key variable is not set: its list is public, so it asks without a key", async () => {
    const env = tenv();
    writeConfig(env);
    const r = await cli(['settings', 'models', 'gw', '--json'], env);
    expect(r.json().accounts[0]).toMatchObject({ account: 'gw', source: 'live' });
    expect(gatewayCalls[0].headers.authorization).toBeUndefined();
  });

  it('an account local.json does not have: says which ones it has', async () => {
    const env = tenv();
    writeConfig(env);
    const r = await cli(['settings', 'models', 'nope'], env);
    expect(r.code).toBe(1);
    expect(r.error().message).toMatch(/No account "nope" in local\.json\. It has gw, zai, chatgpt\./);
  });
});
