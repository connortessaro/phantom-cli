import { describe, it, expect, afterEach, vi } from 'vitest';
import { RUN_TOKEN, asAgent } from '../helpers/record-line.ts';
import path from 'node:path';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tracesFolder } from '../../src/local/traces.mts';
import { startRouter } from '../../src/local/command.mts';
import { tenv, tmp, cli, cleanDirs, type Env } from '../helpers/env.ts';
import { localConfigPath, readLocalConfig, writeLocalConfig } from '../../src/local/config.mts';
import { requestLogPaths } from '../../src/local/request-log.mts';
import { startFakeOpenAI, routeFetch, signIn } from '../helpers/fake-openai.ts';
import { BASE, json } from '../helpers/fetch.ts';
import { ZAI_PLAN, api, modelsDevCatalog, modelsDevModel, modelsDevProvider, saveCatalog } from '../helpers/catalog.ts';
import { STARTER, STARTER_FILE } from '../helpers/fixtures.ts';
import { saveMadeKey } from '../helpers/old-keys.ts';
import { savedPhantomKey } from '../../src/agents/phantom-key.mts';

const KEY = 'planted-status-placeholder';
const MADE_KEY = 'sk-phantom-made-placeholder';

/** Phantom's side of a run: a new key from POST /cli-keys, Standard from POST /tier, and null for any other address. */
function phantomAnswer(url: string): Response | null {
  if (url === `${BASE}/cli-keys`) return json({ api_key: MADE_KEY }, 201);
  if (url === `${BASE}/tier`) return json({ tier: 'standard', reason: 'router:fall_open' });
  return null;
}

afterEach(cleanDirs);

async function router(env: Env) {
  let err = '';
  const line = (text: string) => void (err += text + '\n');
  const started = await startRouter({ env, token: RUN_TOKEN, notify: line, warn: line, warnAfterRun: line });
  return { ...started, err: () => err };
}

describe('phantom settings show', () => {
  it('show names where each key comes from and whether it is found, never its value', async () => {
    const env = tenv();
    writeLocalConfig(env, STARTER);

    const unset = await cli(['settings', 'show', '--json'], env);
    expect(JSON.parse(unset.out).keys).toEqual([
      { account: 'gateway', kind: 'vercel', label: 'Vercel AI Gateway', source: { from: 'env', name: 'AI_GATEWAY_API_KEY' }, host: 'https://ai-gateway.vercel.sh', found: false, problem: 'AI_GATEWAY_API_KEY is not set in this shell', fix: 'phantom settings key set gateway' },
    ]);

    const set = await cli(['settings', 'show', '--table'], { ...env, AI_GATEWAY_API_KEY: KEY });
    expect(set.code).toBe(0);
    expect(set.out).toContain('Key for gateway (Vercel AI Gateway): environment variable AI_GATEWAY_API_KEY, found');
    expect(set.out).toMatch(/Standard: deepseek\/deepseek-v4\.1-flash-1017 on gateway/);
    expect(set.out + set.err).not.toContain(KEY);
  });

  it('status says whether ChatGPT is signed in, and with plan use; a chatgpt-plan account needs no key variable', async () => {
    const realFetch = globalThis.fetch;
    const fake = await startFakeOpenAI();
    routeFetch(fake, realFetch, () => {
      throw new Error('no other calls');
    });
    try {
      const env = tenv({ AI_GATEWAY_API_KEY: KEY });
      writeLocalConfig(env, STARTER);
      writeFileSync(localConfigPath(env), JSON.stringify({ ...STARTER_FILE, accounts: { ...STARTER_FILE.accounts, chatgpt: { kind: 'chatgpt-plan' } }, tiers: { ...STARTER.tiers, frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' } } }));
      const before = await cli(['settings', 'show', '--table'], env);
      expect(before.out).toContain('ChatGPT: not signed in. Run phantom settings chatgpt login.');
      expect(JSON.parse((await cli(['settings', 'show', '--json'], env)).out)).toMatchObject({ chatgpt: { signed_in: false }, keys: [{ account: 'gateway' }] });

      await signIn(env, fake, realFetch);
      const after = await cli(['settings', 'show', '--table'], env);
      expect(after.out).toContain('ChatGPT: signed in as connor@example.com, plan use on');
      expect(after.out).toContain('Frontier: gpt-6.1-sol on chatgpt');
      for (const token of [...fake.issued.access, ...fake.issued.refresh]) expect(after.out).not.toContain(token);

      fake.behave.scope = 'email offline_access openid profile';
      await signIn(env, fake, realFetch);
      expect((await cli(['settings', 'show', '--table'], env)).out).toContain('ChatGPT: signed in as connor@example.com, plan use off');
    } finally {
      globalThis.fetch = realFetch;
      await fake.close();
    }
  });

  it('show says whether this computer has a Phantom key for the site it talks to, that phantom makes one on first use, and never the key', async () => {
    const env = tenv();
    writeLocalConfig(env, STARTER);
    expect(JSON.parse((await cli(['settings', 'show', '--json'], env)).out).phantom_key).toEqual({ saved: false });
    expect((await cli(['settings', 'show', '--table'], env)).out).toMatch(/^Phantom key: none yet\. phantom makes one, with no account, the first time it asks Phantom AI for a tier$/m);
    saveMadeKey(env, 'sk-phantom-planted');
    const asJson = await cli(['settings', 'show', '--json'], env);
    const table = await cli(['settings', 'show', '--table'], env);
    expect(JSON.parse(asJson.out).phantom_key).toEqual({ saved: true });
    expect(table.out).toMatch(/^Phantom key: saved\. phantom asks Phantom AI for each tier with it$/m);
    for (const r of [asJson, table]) expect(r.out + r.err).not.toContain('sk-phantom-planted');
    expect(JSON.parse((await cli(['settings', 'show', '--json'], { ...env, PHANTOM_BASE_URL: 'https://other.test' })).out).phantom_key).toEqual({ saved: false });
  });

  it('show says the sensitivity, and whether Improve AI model is on and where traces go', async () => {
    const env = tenv();
    writeFileSync(localConfigPath(env), JSON.stringify({ ...STARTER_FILE, sensitivity: 'strict', improveAiModel: true }));
    expect(JSON.parse((await cli(['settings', 'show', '--json'], env)).out)).toMatchObject({
      sensitivity: 'strict',
      improve_ai_model: { on: true, do_not_track: false, traces_folder: tracesFolder(env) },
    });
    writeFileSync(localConfigPath(env), JSON.stringify(STARTER_FILE));
    expect(JSON.parse((await cli(['settings', 'show', '--json'], env)).out)).toMatchObject({
      sensitivity: 'balanced',
      improve_ai_model: { on: false },
    });
  });
});

describe('phantom on this computer (startRouter, which phantom pi runs)', () => {
  it('refuses to start until each key variable a tier names is set, naming only the variable', async () => {
    const env = tenv();
    writeLocalConfig(env, STARTER);
    await expect(router(env)).rejects.toThrow(/No key for gateway: AI_GATEWAY_API_KEY is not set in this shell/);
    expect((await cli(['settings', 'nope'], env)).error().code).toBe('config_usage');
  });

  it("starts without a key for an account no tier uses, and warns once about Z.ai's tool rule", async () => {
    const env = tenv({ ZAI_API_KEY: 'zai_planted_99' });
    writeLocalConfig(env, STARTER);
    const config = {
      accounts: { gateway: { kind: 'gateway', keyEnv: 'AI_GATEWAY_API_KEY' }, zai: { kind: 'zai-coding-plan', keyEnv: 'ZAI_API_KEY' } },
      tiers: { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'zai', model: 'glm-5.4' } },
    };
    writeFileSync(localConfigPath(env), JSON.stringify(config));
    const r = await router(env);
    expect(r.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect((await asAgent(`${r.url}/v1/models`)).status).toBe(200);
    await r.close();
    expect(r.err().match(/Z\.ai limits the coding plan to supported tools, and this is not one\. Your account, your risk\./g)).toHaveLength(1);
    expect(r.err()).not.toContain('zai_planted_99');
  });

  it('starts with a ChatGPT plan tier and no sign-in: says the tier answers 503', async () => {
    const env = tenv({ AI_GATEWAY_API_KEY: KEY });
    writeLocalConfig(env, STARTER);
    writeFileSync(localConfigPath(env), JSON.stringify({ ...STARTER_FILE, accounts: { ...STARTER_FILE.accounts, chatgpt: { kind: 'chatgpt-plan' } }, tiers: { ...STARTER.tiers, frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' } } }));
    const r = await router(env);
    await r.close();
    expect(r.err()).toContain('Not signed in with ChatGPT. Run phantom settings chatgpt login. Until then, a tier on the ChatGPT plan answers 503.');
  });

  it('starts with a ChatGPT sign-in whose token runs out soon: no warning, since the first plan request refreshes it', async () => {
    const realFetch = globalThis.fetch;
    const fake = await startFakeOpenAI();
    routeFetch(fake, realFetch, () => {
      throw new Error('no other calls');
    });
    try {
      const env = tenv({ AI_GATEWAY_API_KEY: KEY });
      writeLocalConfig(env, STARTER);
      writeFileSync(localConfigPath(env), JSON.stringify({ ...STARTER_FILE, accounts: { ...STARTER_FILE.accounts, chatgpt: { kind: 'chatgpt-plan' } }, tiers: { ...STARTER.tiers, frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' } } }));
      fake.behave.expiresIn = 60;
      await signIn(env, fake, realFetch);
      const r = await router(env);
      await r.close();
      expect(r.err()).not.toContain('Until then');
    } finally {
      globalThis.fetch = realFetch;
      await fake.close();
    }
  });

  it("a request log that can't be saved: the next answer's warning says so, once, while the agent runs", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) =>
      phantomAnswer(String(input)) ??
      (String(input).startsWith('https://ai-gateway.vercel.sh/')
        ? new Response(JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 1 } }), { headers: { 'content-type': 'application/json' } })
        : realFetch(input, init))) as typeof fetch;
    try {
      const env = tenv({ AI_GATEWAY_API_KEY: KEY });
      writeLocalConfig(env, STARTER);
      mkdirSync(requestLogPaths(env).current, { recursive: true });
      const server = await router(env);
      const ask = async () => {
        const r = await asAgent(`${server.url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
        await r.text();
        return r.headers.get('x-phantom-local-notice') ?? '';
      };
      expect(await ask()).not.toMatch(/could not save/);
      await vi.waitFor(() => expect(server.err()).toMatch(/could not save the request log/));
      expect(await ask()).toMatch(/^phantom: .*phantom could not save the request log at .*requests\.jsonl \(EISDIR\)\. Requests still go through\.$/);
      expect(await ask()).not.toMatch(/could not save/);
      await server.close();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("a new image goes to the tier whose model reads images, on top of the server's tier: Frontier's glm-5.4 drops them, so Standard's glm-5.3-flash answers", async () => {
    const realFetch = globalThis.fetch;
    const models: string[] = [];
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      if (String(input) === `${BASE}/tier`) return json({ tier: 'frontier', reason: 'said-failed' });
      if (!String(input).startsWith('https://api.z.ai/')) return realFetch(input, init);
      models.push(JSON.parse(String(init?.body)).model);
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const env = tenv({ ZAI_API_KEY: 'planted-zai-placeholder' });
      saveMadeKey(env, 'sk-phantom-planted');
      writeLocalConfig(env, STARTER);
      const zaiTiers = {
        accounts: { zai: { kind: 'zai-coding-plan', keyEnv: 'ZAI_API_KEY' } },
        tiers: { standard: { account: 'zai', model: 'glm-5.3-flash' }, frontier: { account: 'zai', model: 'glm-5.4' } },
      };
      writeFileSync(localConfigPath(env), JSON.stringify(zaiTiers));
      saveCatalog(env, modelsDevCatalog(ZAI_PLAN));
      const server = await router(env);
      const ask = async (content: unknown) => {
        const messages = [{ role: 'user', content: 'fix the login' }, { role: 'assistant', content: 'Done, I changed auth.ts.' }, { role: 'user', content }];
        const r = await asAgent(`${server.url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages }) });
        await r.text();
        return { tier: r.headers.get('x-phantom-local-tier'), reason: r.headers.get('x-phantom-local-reason'), status: r.headers.get('x-phantom-local-status') };
      };
      expect(await ask('Still broken.')).toMatchObject({ tier: 'frontier', reason: 'said-failed' });
      const screenshot = [{ type: 'text', text: 'Still broken.' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }];
      expect(await ask(screenshot)).toEqual({ tier: 'standard', reason: 'image', status: "phantom: Standard, glm-5.3-flash on zai, an image Frontier's model can't read" });
      expect(models).toEqual(['glm-5.4', 'glm-5.3-flash']);
      await server.close();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("a trace that can't be saved: the next answer's warning says so", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) =>
      phantomAnswer(String(input)) ??
      (String(input).startsWith('https://ai-gateway.vercel.sh/')
        ? new Response(JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 1 } }), { headers: { 'content-type': 'application/json' } })
        : realFetch(input, init))) as typeof fetch;
    try {
      const env = tenv({ AI_GATEWAY_API_KEY: KEY });
      writeLocalConfig(env, STARTER);
      writeFileSync(localConfigPath(env), JSON.stringify({ ...STARTER_FILE, log: false, improveAiModel: true }));
      mkdirSync(path.dirname(tracesFolder(env)), { recursive: true });
      writeFileSync(tracesFolder(env), '');
      const server = await router(env);
      const ask = async () => {
        const r = await asAgent(`${server.url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
        await r.text();
        return r.headers.get('x-phantom-local-notice') ?? '';
      };
      await ask();
      await vi.waitFor(() => expect(server.err()).toMatch(/could not save a trace/));
      expect(await ask()).toMatch(/phantom could not save a trace in /);
      await server.close();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('saves each request to requests.jsonl, finishing the last write before it closes, and saves nothing with "log": false', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) =>
      phantomAnswer(String(input)) ??
      (String(input).startsWith('https://ai-gateway.vercel.sh/')
        ? new Response(JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 1 } }), { headers: { 'content-type': 'application/json' } })
        : realFetch(input, init))) as typeof fetch;
    try {
      for (const log of [true, false]) {
        const env = tenv({ AI_GATEWAY_API_KEY: KEY });
        writeLocalConfig(env, STARTER);
        writeFileSync(localConfigPath(env), JSON.stringify({ ...STARTER_FILE, log }));
        const server = await router(env);
        expect(server.logFile).toBe(log ? requestLogPaths(env).current : null);
        const r = await asAgent(`${server.url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
        expect(r.status).toBe(200);
        await r.text();
        await server.close();
        const file = requestLogPaths(env).current;
        if (log) {
          const [line] = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
          expect(line).toMatchObject({ id: r.headers.get('x-phantom-local-request-id'), account: 'gateway', tokens: { in: 5, out: 1 } });
        } else {
          expect(existsSync(file)).toBe(false);
        }
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  function gatewayAndTier(tier: (body: { messages: unknown[]; sensitivity: string }, headers: Headers) => Response, upstream: () => Response) {
    const realFetch = globalThis.fetch;
    const asked: { body: { messages: unknown[]; sensitivity: string }; headers: Headers }[] = [];
    let keysMade = 0;
    globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url === `${BASE}/cli-keys` && init.method === 'POST') {
        keysMade += 1;
        return json({ api_key: MADE_KEY }, 201);
      }
      if (url === `${BASE}/tier`) {
        const question = { body: JSON.parse(String(init.body)), headers: new Headers(init.headers) };
        asked.push(question);
        return tier(question.body, question.headers);
      }
      return url.startsWith('https://ai-gateway.vercel.sh/') ? upstream() : realFetch(input, init);
    }) as typeof fetch;
    return { asked, keysMade: () => keysMade, restore: () => void (globalThis.fetch = realFetch) };
  }
  const usage = () => json({ usage: { prompt_tokens: 5, completion_tokens: 1 } });
  const hello = () => json({ choices: [{ message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }] });

  it("asks Phantom's server for the tier on the Phantom key, with local.json's sensitivity and the agent's session, and saves its reason", async () => {
    const server = gatewayAndTier((body) => json({ tier: 'standard', reason: `router:${body.sensitivity}` }), usage);
    try {
      const env = tenv({ AI_GATEWAY_API_KEY: KEY });
      saveMadeKey(env, 'sk-phantom-planted');
      writeFileSync(localConfigPath(env), JSON.stringify({ ...STARTER_FILE, sensitivity: 'conservative' }));
      const r = await router(env);
      const messages = [{ role: 'user', content: 'hi' }];
      await (await asAgent(`${r.url}/v1/chat/completions`, { method: 'POST', headers: { 'x-phantom-session': 'pi-session-1' }, body: JSON.stringify({ messages }) })).text();
      await r.close();
      const [line] = readFileSync(requestLogPaths(env).current, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(line).toMatchObject({ picked: 'standard', reason: 'router:conservative', sensitivity: 'conservative' });
      expect(line).not.toHaveProperty('router_version');
      expect(server.asked).toHaveLength(1);
      expect(server.asked[0].body).toEqual({ messages, sensitivity: 'conservative' });
      expect(server.asked[0].headers.get('authorization')).toBe('Bearer sk-phantom-planted');
      expect(server.asked[0].headers.get('x-phantom-session')).toBe('pi-session-1');
      expect(r.err()).not.toContain('sk-phantom-planted');
      expect(server.keysMade()).toBe(0);
    } finally {
      server.restore();
    }
  });

  it('with no Phantom key: makes none at start, makes one with no account at the first tier ask, saves it, and asks every tier with it', async () => {
    const server = gatewayAndTier(() => json({ tier: 'standard', reason: 'router:fall_open' }), usage);
    try {
      const env = tenv({ AI_GATEWAY_API_KEY: KEY });
      writeLocalConfig(env, STARTER);
      const r = await router(env);
      expect(server.keysMade()).toBe(0);
      for (const content of ['hi', 'again']) {
        const answer = await asAgent(`${r.url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content }] }) });
        await answer.text();
        expect(answer.headers.get('x-phantom-local-tier')).toBe('standard');
        expect(answer.headers.get('x-phantom-local-reason')).toBe('router:fall_open');
      }
      await r.close();
      expect(server.keysMade()).toBe(1);
      expect(server.asked.map((question) => question.headers.get('authorization'))).toEqual([`Bearer ${MADE_KEY}`, `Bearer ${MADE_KEY}`]);
      expect(savedPhantomKey(env)).toBe(MADE_KEY);
      expect(r.err()).not.toContain(MADE_KEY);
      expect(r.err()).not.toMatch(/Phantom key/);
    } finally {
      server.restore();
    }
  });

  it('saves traces only when local.json turns them on, and the last one lands before close returns', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) =>
      phantomAnswer(String(input)) ??
      (String(input).startsWith('https://ai-gateway.vercel.sh/')
        ? new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } })
        : realFetch(input, init))) as typeof fetch;
    try {
      for (const improveAiModel of [true, false]) {
        const env = tenv({ AI_GATEWAY_API_KEY: KEY });
        writeFileSync(localConfigPath(env), JSON.stringify({ ...STARTER_FILE, improveAiModel }));
        const server = await router(env);
        await (await asAgent(`${server.url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) })).text();
        await server.close();
        if (improveAiModel) {
          const lines = readdirSync(tracesFolder(env)).flatMap((f) => readFileSync(path.join(tracesFolder(env), f), 'utf8').trim().split('\n'));
          expect(lines.map((l) => JSON.parse(l).answer.text)).toEqual(['hello']);
        } else {
          expect(existsSync(tracesFolder(env))).toBe(false);
        }
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('phantom on a local.json CLI 1.8.0 wrote', () => {
  const OLD_FILE = {
    accounts: {
      gateway: { kind: 'gateway', key: { from: 'env', name: 'AI_GATEWAY_API_KEY' } },
      zai: { kind: 'zai-coding-plan', key: { from: 'env', name: 'ZAI_API_KEY' } },
      chatgpt: { kind: 'chatgpt-plan' },
    },
    tiers: {
      standard: { account: 'zai', model: 'glm-5.4' },
      frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' },
    },
  };

  it('sends Standard and Frontier to the same URLs as before, and keeps the host each key account reached, saying so once', async () => {
    const realFetch = globalThis.fetch;
    const fake = await startFakeOpenAI();
    let tier = 'standard';
    const sent: string[] = [];
    const calls = routeFetch(fake, realFetch, (url) => {
      if (url === `${BASE}/cli-keys`) return json({ api_key: MADE_KEY }, 201);
      if (url === `${BASE}/tier`) return json({ tier, reason: 'router:auto' });
      sent.push(url);
      return json({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } });
    });
    try {
      const env = tenv({ AI_GATEWAY_API_KEY: KEY, ZAI_API_KEY: 'planted-zai-placeholder' });
      writeLocalConfig(env, STARTER);
      writeFileSync(localConfigPath(env), JSON.stringify(OLD_FILE));
      await signIn(env, fake, realFetch);
      const r = await router(env);
      for (const pick of ['standard', 'frontier']) {
        tier = pick;
        await (await asAgent(`${r.url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) })).text();
      }
      await r.close();
      expect(sent).toEqual(['https://api.z.ai/api/coding/paas/v4/chat/completions']);
      expect(calls.mock.calls.map(([url]) => String(url))).toContain('https://api.openai.com/v1/responses');
      const after = JSON.parse(readFileSync(localConfigPath(env), 'utf8'));
      expect(after.accounts).toEqual({
        gateway: { kind: 'vercel', key: { from: 'env', name: 'AI_GATEWAY_API_KEY' } },
        zai: { kind: 'zai-coding-plan', key: { from: 'env', name: 'ZAI_API_KEY' }, host: 'https://api.z.ai' },
        chatgpt: { kind: 'openai-chatgpt' },
      });
      expect(after.tiers).toEqual(OLD_FILE.tiers);
      expect(r.err()).toContain("phantom now sends zai's key only to https://api.z.ai, the address models.dev gives for it today.");
      const again = await router(env);
      await again.close();
      expect(again.err()).not.toContain('phantom now sends');
    } finally {
      globalThis.fetch = realFetch;
      await fake.close();
    }
  });

  it("stops at start, changing nothing, for a target whose URL holds a placeholder or whose model doesn't speak Chat Completions", async () => {
    const env = tenv({ AZURE_API_KEY: 'planted-azure-placeholder', OPENAI_API_KEY: 'planted-openai-placeholder' });
    writeLocalConfig(env, STARTER);
    const file = (standard: object) => ({
      accounts: { azure: { kind: 'azure', key: { from: 'env', name: 'AZURE_API_KEY' } }, openai: { kind: 'openai', key: { from: 'env', name: 'OPENAI_API_KEY' } } },
      tiers: { standard, frontier: { account: 'openai', model: 'gpt-5.2-pro' } },
    });
    writeFileSync(localConfigPath(env), JSON.stringify(file({ account: 'azure', model: 'gpt-6.1-sol' })));
    await expect(router(env)).rejects.toMatchObject({ code: 'local_provider_address', message: expect.stringContaining('${AZURE_RESOURCE_NAME}') });
    writeFileSync(localConfigPath(env), JSON.stringify(file({ account: 'openai', model: 'gpt-5.2-pro' })));
    await expect(router(env)).rejects.toMatchObject({ code: 'local_model_api' });
  });
});

describe('the address each key account keeps (host)', () => {
  const MOVED = modelsDevCatalog(modelsDevProvider('zai-coding-plan', [modelsDevModel('glm-5.4', api({ 'chat-completions': 'https://api.moved-zai.test/v4' }))], { name: 'Z.AI Coding Plan' }));
  const setup = () => {
    const env = tenv({ ZAI_API_KEY: 'planted-zai-host-placeholder', PHANTOM_KEYCHAIN: '0' });
    writeFileSync(localConfigPath(env), JSON.stringify({
      accounts: { zai: { kind: 'zai-coding-plan', key: { from: 'env', name: 'ZAI_API_KEY' }, host: 'https://api.z.ai' } },
      tiers: { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'zai', model: 'glm-5.4' } },
    }));
    return env;
  };

  it('a catalog that moves a provider elsewhere stops the start, naming both addresses and the one command that moves the key', async () => {
    const env = setup();
    saveCatalog(env, MOVED);
    const before = readFileSync(localConfigPath(env), 'utf8');
    await expect(router(env)).rejects.toMatchObject({
      code: 'local_provider_host_changed',
      message: "zai:glm-5.4: models.dev now says Z.AI Coding Plan answers at https://api.moved-zai.test, but zai's key goes only to https://api.z.ai, so phantom won't send it there. If Z.AI Coding Plan did move, run phantom settings key trust zai https://api.moved-zai.test.",
    });
    expect(readFileSync(localConfigPath(env), 'utf8')).toBe(before);
  });

  it('key trust moves the key only to an address models.dev gives for the provider, and then the router starts', async () => {
    const env = setup();
    saveCatalog(env, MOVED);
    const wrong = await cli(['settings', 'key', 'trust', 'zai', 'https://evil.test'], env);
    expect(wrong.error()).toMatchObject({ code: 'local_host_unknown', message: "models.dev doesn't give https://evil.test for Z.AI Coding Plan; it gives https://api.moved-zai.test. local.json is unchanged." });
    const trusted = await cli(['settings', 'key', 'trust', 'zai', 'https://api.moved-zai.test', '--table'], env);
    expect(trusted.code, trusted.err).toBe(0);
    expect(trusted.out).toBe("phantom now sends zai's key only to https://api.moved-zai.test, no longer to https://api.z.ai.\n");
    expect(JSON.parse(readFileSync(localConfigPath(env), 'utf8')).accounts.zai.host).toBe('https://api.moved-zai.test');
    const r = await router(env);
    await r.close();
    expect(r.err()).not.toContain('phantom now sends');
  });

  it('local.json refuses a host that is not an https address of its own', () => {
    const env = setup();
    const onDisk = JSON.parse(readFileSync(localConfigPath(env), 'utf8'));
    for (const host of ['http://api.z.ai', 'https://api.z.ai/v4', 'api.z.ai']) {
      writeFileSync(localConfigPath(env), JSON.stringify({ ...onDisk, accounts: { zai: { ...onDisk.accounts.zai, host } } }));
      expect(() => readLocalConfig(env)).toThrow(/accounts\.zai\.host must be the https address phantom sends this account's key to/);
    }
  });
});
