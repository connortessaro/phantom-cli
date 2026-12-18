import { describe, it, expect, afterEach } from 'vitest';
import { RUN_TOKEN } from '../helpers/record-line.ts';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { catalogFile, loadCatalog, parseCatalog, refreshCatalog, refreshCatalogInBackground, trimCatalog } from '../../src/catalog/catalog.mts';
import { makePrivateFolder, stateDir } from '../../src/core/state.mts';
import { localConfigPath } from '../../src/local/config.mts';
import { listModels, readsImages } from '../../src/local/models.mts';
import { startRouter } from '../../src/local/command.mts';
import { createElement } from 'react';
import { render } from 'ink-testing-library';
import { Workspace } from '../../src/workspace/workspace.tsx';
import { IMAGE_INPUT, ZAI_PLAN, fillerProviders, modelsDevCatalog, modelsDevModel, modelsDevProvider, saveCatalog } from '../helpers/catalog.ts';
import { cleanDirs, cli, tenv, type Env } from '../helpers/env.ts';

const realFetch = globalThis.fetch;
const servers: Array<() => Promise<void>> = [];

afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const close of servers.splice(0)) await close();
  cleanDirs();
});

type Answer = { status: number; body?: string; headers?: Record<string, string> } | 'never';

async function fakeModelsDev(answer: (headers: http.IncomingHttpHeaders) => Answer) {
  const seen: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
  const gaveUp = { count: 0 };
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    res.on('close', () => {
      if (!res.writableFinished) gaveUp.count += 1;
    });
    const reply = answer(req.headers);
    if (reply === 'never') return;
    res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
    res.end(reply.body ?? '');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  servers.push(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  const port = (server.address() as AddressInfo).port;
  const address = `https://models-dev.test:${port}`;
  const before = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    return before(url.startsWith(address) ? `http://127.0.0.1:${port}${url.slice(address.length)}` : input, init);
  }) as typeof fetch;
  return { url: `${address}/api.json`, seen, gaveUp };
}

const serving = (catalog: Record<string, unknown>, etag = '"v2"'): Answer => ({ status: 200, body: JSON.stringify(catalog), headers: { etag } });

const FRESH = modelsDevCatalog(...fillerProviders(250), modelsDevProvider('fresh', [modelsDevModel('fresh-model')]));

const OLD = modelsDevCatalog(modelsDevProvider('old', [modelsDevModel('old-model')]));

const DAY = 24 * 60 * 60 * 1000;

const savedFile = (env: Env) => JSON.parse(readFileSync(catalogFile(env), 'utf8'));

async function waitFor(check: () => boolean) {
  for (let tries = 0; tries < 200 && !check(); tries++) await new Promise((done) => setTimeout(done, 10));
}

describe('catalog: parsing models.dev entries', () => {
  const fixture = {
    acme: modelsDevProvider(
      'acme',
      [
        modelsDevModel('good', {
          name: 'Good Model',
          ...IMAGE_INPUT,
          limit: { context: 128_000, output: 8_000 },
          api: { 'chat-completions': { base_url: 'https://acme.test/v1' }, responses: { base_url: 'https://acme.test/v1' }, converse: { base_url: 'https://other.test' } },
          recommended_api: 'responses',
          cost: { text: { input: { price: 3, cache: { read: 0.3, write: 3.75 } }, output: { price: 15 } } },
        }),
        modelsDevModel('bad-field', { limit: { context: 'big' } }),
        modelsDevModel('messages-only', {
          modalities: { input: ['image'], output: ['text'] },
          capabilities: undefined,
          limit: undefined,
          api: { messages: { base_url: 'https://acme.test/anthropic' } },
          recommended_api: 'chat-completions',
        }),
        modelsDevModel('cache-by-time', { cost: { text: { input: { price: 5, cache: { read: 0.5, write: { '5m': 6.25, '1h': 10 } } }, output: { price: 25 } }, multipliers: [{ when: { service_tier: { equals: 'priority' } }, factor: 2 }] } }),
        modelsDevModel('long-context-price', { capabilities: { tools: { supported: false } }, cost: { text: { input: { price: 1 }, output: { price: 2, overrides: [{ when: { context: { gt: 200000 } }, price: 4 }] } } } }),
        modelsDevModel('one-price', { cost: { text: { input: { price: 1 } } } }),
        modelsDevModel('no-url', { api: { 'chat-completions': { base_url: '' } } }),
        modelsDevModel('embedder', { type: 'embedding' }),
        modelsDevModel('bedrock-only', { api: { converse: { base_url: 'https://bedrock.test' } } }),
      ],
      { name: 'Acme AI', env: ['ACME_API_KEY', 'ACME_TOKEN'] },
    ),
    quiet: modelsDevProvider('quiet', []),
    broken: { id: 5, name: 'Broken', env: [], models: {} },
  };

  it('keeps each chat model on the three APIs, with every field the data shape names, and skips the rest', () => {
    const catalog = parseCatalog(fixture);
    expect(Object.keys(catalog)).toEqual(['acme', 'quiet']);
    expect(catalog.quiet).toEqual({ id: 'quiet', name: 'Provider quiet', keyEnv: ['QUIET_API_KEY'], models: {} });
    const acme = catalog.acme;
    expect({ id: acme.id, name: acme.name, keyEnv: acme.keyEnv }).toEqual({ id: 'acme', name: 'Acme AI', keyEnv: ['ACME_API_KEY', 'ACME_TOKEN'] });
    expect(Object.keys(acme.models)).toEqual(['good', 'messages-only', 'cache-by-time', 'long-context-price', 'one-price', 'no-url']);
    expect(acme.models.good).toEqual({
      id: 'good',
      name: 'Good Model',
      readsImages: true,
      callsTools: true,
      contextTokens: 128_000,
      price: { inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, varies: false },
      apis: { 'chat-completions': { baseUrl: 'https://acme.test/v1' }, responses: { baseUrl: 'https://acme.test/v1' } },
      recommendedApi: 'responses',
    });
  });

  it('fills what an entry leaves out: no tools, no context size, no price, and the first API it has when the recommended one is missing', () => {
    const { models } = parseCatalog(fixture).acme;
    expect(models['messages-only']).toEqual({
      id: 'messages-only',
      name: 'MESSAGES-ONLY',
      readsImages: true,
      callsTools: false,
      contextTokens: 0,
      price: null,
      apis: { messages: { baseUrl: 'https://acme.test/anthropic' } },
      recommendedApi: 'messages',
    });
    expect(models['one-price'].price).toBeNull();
    expect(models['no-url'].apis).toEqual({ 'chat-completions': { baseUrl: null } });
    expect(models['one-price'].readsImages).toBe(false);
  });

  it("glm-5.4 on Z.ai's Coding Plan doesn't read images, whatever the catalog lists, and its other models follow the catalog", () => {
    const listed = modelsDevCatalog(modelsDevProvider('zai-coding-plan', [modelsDevModel('glm-5.4', IMAGE_INPUT), modelsDevModel('glm-5.3-flash', IMAGE_INPUT), modelsDevModel('glm-5.3')]));
    const { models } = parseCatalog(listed)['zai-coding-plan'];
    expect(models['glm-5.4'].readsImages).toBe(false);
    expect(models['glm-5.3-flash'].readsImages).toBe(true);
    expect(models['glm-5.3'].readsImages).toBe(false);
  });

  it('a cache write price by cache time takes the first; multipliers or overrides mark the price as one that varies', () => {
    const { models } = parseCatalog(fixture).acme;
    expect(models['cache-by-time'].price).toEqual({ inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25, varies: true });
    expect(models['long-context-price'].price).toEqual({ inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: null, cacheWritePerMillion: null, varies: true });
    expect(models['long-context-price'].callsTools).toBe(false);
  });

  it('something that is not a catalog parses to no providers', () => {
    expect(parseCatalog(null)).toEqual({});
    expect(parseCatalog([fixture.acme])).toEqual({});
    expect(trimCatalog('nope')).toEqual({});
  });

  it('the trimmed copy, the one saved and built in, parses the same as the whole catalog', () => {
    const trimmed = trimCatalog(fixture);
    expect(parseCatalog(trimmed)).toEqual(parseCatalog(fixture));
    expect(JSON.stringify(trimmed).length).toBeLessThan(JSON.stringify(fixture).length);
  });
});

describe('catalog: loading without the network', () => {
  it('with no saved copy, the snapshot built into the CLI: at least 250 providers, the three phantom reads among them', () => {
    globalThis.fetch = (() => {
      throw new Error('no fetch while loading');
    }) as typeof fetch;
    const catalog = loadCatalog(tenv());
    expect(Object.keys(catalog).length).toBeGreaterThanOrEqual(250);
    for (const provider of ['vercel', 'zai-coding-plan', 'openai-chatgpt']) expect(Object.keys(catalog[provider].models).length).toBeGreaterThan(0);
  });

  it('with a saved copy, the saved copy, even an old one', () => {
    const env = tenv();
    saveCatalog(env, OLD, { fetchedAt: Date.now() - 30 * DAY });
    expect(Object.keys(loadCatalog(env))).toEqual(['old']);
  });

  it("with a saved copy that doesn't parse, the snapshot", () => {
    const env = tenv();
    makePrivateFolder(env, path.dirname(catalogFile(env)));
    writeFileSync(catalogFile(env), '{"fetchedAt": 1, "catalog": {"old"');
    expect(loadCatalog(env)['zai-coding-plan']).toBeDefined();
  });
});

describe('catalog: the fetch', () => {
  it('a saved copy under a day old makes no request', async () => {
    const fake = await fakeModelsDev(() => serving(FRESH));
    const env = tenv({ PHANTOM_CATALOG_URL: fake.url });
    saveCatalog(env, OLD, { fetchedAt: Date.now() - DAY + 60_000 });
    await refreshCatalog(env);
    expect(fake.seen).toHaveLength(0);
  });

  it('an old saved copy makes one request; the catalog it gets is saved, mode 600 in a mode 700 folder, and the next load sees it', async () => {
    const fake = await fakeModelsDev(() => serving(FRESH, '"fresh-1"'));
    const env = tenv({ PHANTOM_CATALOG_URL: fake.url });
    saveCatalog(env, OLD, { fetchedAt: Date.now() - DAY - 60_000 });
    expect(Object.keys(loadCatalog(env))).toEqual(['old']);
    await refreshCatalog(env);
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0].url).toBe('/api.json');
    expect(loadCatalog(env).fresh.models['fresh-model'].id).toBe('fresh-model');
    expect(savedFile(env)).toMatchObject({ etag: '"fresh-1"', fetchedAt: expect.closeTo(Date.now(), -4) });
    expect(statSync(catalogFile(env)).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(catalogFile(env))).mode & 0o777).toBe(0o700);
    expect(statSync(stateDir(env)).mode & 0o777).toBe(0o700);
    await refreshCatalog(env);
    expect(fake.seen).toHaveLength(1);
  });

  it('with no saved copy, the fetch writes the first one', async () => {
    const fake = await fakeModelsDev(() => serving(FRESH));
    const env = tenv({ PHANTOM_CATALOG_URL: fake.url });
    await refreshCatalog(env);
    expect(fake.seen[0].headers['if-none-match']).toBeUndefined();
    expect(Object.keys(savedFile(env).catalog)).toContain('fresh');
  });

  it("a 304 for the saved ETag keeps the catalog and moves the saved time", async () => {
    const fake = await fakeModelsDev((headers) => (headers['if-none-match'] === '"old-1"' ? { status: 304 } : serving(FRESH)));
    const env = tenv({ PHANTOM_CATALOG_URL: fake.url });
    const before = Date.now() - 2 * DAY;
    saveCatalog(env, OLD, { fetchedAt: before, etag: '"old-1"' });
    await refreshCatalog(env);
    expect(fake.seen).toHaveLength(1);
    const saved = savedFile(env);
    expect(saved.fetchedAt).toBeGreaterThan(before + DAY);
    expect(saved.etag).toBe('"old-1"');
    expect(Object.keys(parseCatalog(saved.catalog))).toEqual(['old']);
  });

  const failures: Array<[string, Answer]> = [
    ['a 500', { status: 500, body: '{"error":"down"}' }],
    ['bad JSON', { status: 200, body: '{"acme": {' }],
    ['a catalog with too few providers', serving(modelsDevCatalog(modelsDevProvider('only', [modelsDevModel('one')])))],
  ];
  for (const [what, answer] of failures) {
    it(`${what} leaves the saved copy as it was`, async () => {
      const fake = await fakeModelsDev(() => answer);
      const env = tenv({ PHANTOM_CATALOG_URL: fake.url });
      saveCatalog(env, OLD, { fetchedAt: Date.now() - 2 * DAY });
      const before = readFileSync(catalogFile(env), 'utf8');
      await refreshCatalog(env);
      expect(fake.seen).toHaveLength(1);
      expect(readFileSync(catalogFile(env), 'utf8')).toBe(before);
    });
  }

  it('a models.dev that never answers is given up on, and the saved copy stays', async () => {
    const fake = await fakeModelsDev(() => 'never');
    const env = tenv({ PHANTOM_CATALOG_URL: fake.url });
    saveCatalog(env, OLD, { fetchedAt: Date.now() - 2 * DAY });
    const before = readFileSync(catalogFile(env), 'utf8');
    await refreshCatalog(env, AbortSignal.timeout(200));
    expect(fake.seen).toHaveLength(1);
    expect(readFileSync(catalogFile(env), 'utf8')).toBe(before);
  });

  it('PHANTOM_CATALOG_URL=off fetches nothing, and a value that is not an https:// address stops the command, naming the variable', async () => {
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches += 1;
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const off = tenv({ PHANTOM_CATALOG_URL: 'off' });
    saveCatalog(off, OLD, { fetchedAt: Date.now() - 2 * DAY });
    expect(await refreshCatalog(off)).toEqual({ done: 'off' });
    for (const setting of ['models dot dev', 'http://models.dev/api.json']) {
      const env = tenv({ PHANTOM_CATALOG_URL: setting });
      saveCatalog(env, OLD, { fetchedAt: Date.now() - 2 * DAY });
      await expect(refreshCatalog(env)).rejects.toMatchObject({ code: 'catalog_url_invalid', message: expect.stringContaining('PHANTOM_CATALOG_URL must be an https:// address') });
      expect(() => refreshCatalogInBackground(env)).toThrow(/PHANTOM_CATALOG_URL must be an https:\/\/ address/);
    }
    expect(fetches).toBe(0);
  });
});

function zaiSetup(extra: Env) {
  const env = tenv({ ZAI_API_KEY: 'planted-zai-catalog-placeholder', ...extra });
  makePrivateFolder(env, stateDir(env));
  writeFileSync(
    localConfigPath(env),
    JSON.stringify({ accounts: { zai: { kind: 'zai-coding-plan', keyEnv: 'ZAI_API_KEY' } }, tiers: { standard: { account: 'zai', model: 'glm-5.3-flash' }, frontier: { account: 'zai', model: 'glm-5.4' } } }),
  );
  saveCatalog(env, modelsDevCatalog(ZAI_PLAN), { fetchedAt: Date.now() - 2 * DAY });
  return env;
}

describe('catalog: who waits for the fetch', () => {
  it('phantom settings models waits for a stale catalog, and lists what the fetch brought', async () => {
    const newer = modelsDevCatalog(...fillerProviders(250), modelsDevProvider('zai-coding-plan', [modelsDevModel('glm-6')]));
    const fake = await fakeModelsDev(() => serving(newer));
    const env = zaiSetup({ PHANTOM_CATALOG_URL: fake.url });
    const r = await cli(['settings', 'models', 'zai', '--json'], env);
    expect(r.code).toBe(0);
    expect(r.json().accounts[0]).toMatchObject({ source: 'catalog', models: [{ id: 'glm-6', name: 'GLM-6' }] });
  });

  it('phantom settings models says when the fetch failed, and lists the saved copy', async () => {
    const fake = await fakeModelsDev(() => ({ status: 500 }));
    const env = zaiSetup({ PHANTOM_CATALOG_URL: fake.url });
    const r = await cli(['settings', 'models', 'zai'], env);
    expect(fake.seen).toHaveLength(1);
    expect(r.err).toMatch(/^Could not fetch models\.dev's catalog \(models-dev\.test:\d+ answered 500\), so these lists come from the copy phantom already had\.\n$/);
    expect(r.out).toContain('glm-5.3-flash');
  });

  it('a models.dev that never answers does not slow phantom settings show or a tier flag: neither asks it', async () => {
    const fake = await fakeModelsDev(() => 'never');
    const env = zaiSetup({ PHANTOM_CATALOG_URL: fake.url });
    const started = Date.now();
    expect((await cli(['settings', 'show'], env)).code).toBe(0);
    expect((await cli(['settings', '--standard', 'zai:glm-5.3'], env)).code).toBe(0);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(fake.seen).toHaveLength(0);
  });

  it('the relay phantom pi starts asks in the background: it starts without waiting for an answer, and closing it drops the request', async () => {
    const fake = await fakeModelsDev(() => 'never');
    const env = zaiSetup({ PHANTOM_CATALOG_URL: fake.url });
    const started = Date.now();
    const router = await startRouter({ env, token: RUN_TOKEN, notify: () => {}, warn: () => {}, warnAfterRun: () => {} });
    await waitFor(() => fake.seen.length > 0);
    expect(fake.gaveUp.count).toBe(0);
    await router.close();
    await waitFor(() => fake.gaveUp.count > 0);
    expect(fake.seen).toHaveLength(1);
    expect(fake.gaveUp.count).toBe(1);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('the settings workspace asks in the background, and leaving it drops the request', async () => {
    const fake = await fakeModelsDev(() => 'never');
    const env = zaiSetup({ PHANTOM_CATALOG_URL: fake.url });
    const ends: unknown[] = [];
    const app = render(createElement(Workspace, { env, runCommand: async () => 0, installed: () => false, onEnd: (end) => void ends.push(end) }));
    await waitFor(() => fake.seen.length > 0);
    app.stdin.write('q');
    await waitFor(() => ends.length > 0);
    app.unmount();
    await waitFor(() => fake.gaveUp.count > 0);
    expect(ends).toEqual([{ type: 'exit', code: 0 }]);
    expect(fake.seen).toHaveLength(1);
    expect(fake.gaveUp.count).toBe(1);
  });
});

describe('catalog: privacy', () => {
  it('the request to models.dev carries no key, no authorization header and nothing that names the person', async () => {
    const fake = await fakeModelsDev(() => serving(FRESH));
    const keys = { ZAI_API_KEY: 'planted-zai-privacy-placeholder', AI_GATEWAY_API_KEY: 'planted-gateway-privacy-placeholder', PHANTOM_API_KEY: 'sk-phantom-planted-privacy' };
    const env = zaiSetup({ PHANTOM_CATALOG_URL: fake.url, USER: 'connor-planted', ...keys });
    await cli(['settings', 'models'], env);
    expect(fake.seen).toHaveLength(1);
    const headers = fake.seen[0].headers;
    expect(headers.authorization).toBeUndefined();
    expect(headers.cookie).toBeUndefined();
    const sent = JSON.stringify(fake.seen[0]);
    for (const secret of [...Object.values(keys), 'connor-planted']) expect(sent).not.toContain(secret);
  });
});

describe('catalog: the readers in local/models', () => {
  const countFetches = () => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string | URL) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ data: [{ id: 'maker/listed', type: 'language', tags: [] }, { id: 'maker/unlisted', type: 'language', tags: ['vision'] }] }));
    }) as typeof fetch;
    return calls;
  };

  it("a Z.ai account lists the catalog's zai-coding-plan models, in its order, with names", async () => {
    const env = tenv();
    saveCatalog(env, modelsDevCatalog(ZAI_PLAN));
    const list = await listModels('zai', { provider: 'zai-coding-plan', signIn: { from: 'env', name: 'ZAI_API_KEY' }, host: null }, env);
    expect(list).toEqual({
      account: 'zai',
      kind: 'zai-coding-plan',
      source: 'catalog',
      models: [
        { id: 'glm-5.4', name: 'GLM-5.4', images: false },
        { id: 'glm-5.3', name: 'GLM-5.3', images: false },
        { id: 'glm-5.3-flash', name: 'GLM-5.3-FLASH', images: true },
      ],
    });
  });

  it('image support comes from the catalog first: Z.ai and the ChatGPT plan with no request, unknown for a model it lacks', async () => {
    const calls = countFetches();
    const env = tenv();
    saveCatalog(env, modelsDevCatalog(ZAI_PLAN, modelsDevProvider('openai-chatgpt', [modelsDevModel('gpt-sees', IMAGE_INPUT), modelsDevModel('gpt-blind')])));
    const zai = { provider: 'zai-coding-plan', signIn: { from: 'env' as const, name: 'ZAI_API_KEY' }, host: null };
    expect(await readsImages('zai', zai, 'glm-5.4', env)).toBe(false);
    expect(await readsImages('zai', zai, 'glm-5.3-flash', env)).toBe(true);
    expect(await readsImages('zai', zai, 'glm-6', env)).toBe('unknown');
    const plan = { provider: 'openai-chatgpt', signIn: { plan: 'chatgpt' as const } };
    expect(await readsImages('chatgpt', plan, 'gpt-sees', env)).toBe(true);
    expect(await readsImages('chatgpt', plan, 'gpt-blind', env)).toBe(false);
    expect(await readsImages('chatgpt', plan, 'gpt-unlisted', env)).toBe('unknown');
    expect(calls).toEqual([]);
  });

  it("a Gateway model the catalog's vercel entry lists answers from it, and one it lacks from the Gateway's vision tag", async () => {
    const calls = countFetches();
    const env = tenv();
    saveCatalog(env, modelsDevCatalog(modelsDevProvider('vercel', [modelsDevModel('maker/listed', IMAGE_INPUT)])));
    const gateway = { provider: 'vercel', signIn: { from: 'env' as const, name: 'AI_GATEWAY_API_KEY' }, host: 'https://ai-gateway.vercel.sh' };
    expect(await readsImages('gw', gateway, 'maker/listed', env)).toBe(true);
    expect(calls).toEqual([]);
    expect(await readsImages('gw', gateway, 'maker/unlisted', env)).toBe(true);
    expect(calls).toEqual(['https://ai-gateway.vercel.sh/v1/models']);
  });
});
