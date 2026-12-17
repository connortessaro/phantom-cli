import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { savePhantomSignIn } from '../../src/agents/phantom-key.mts';
import { writeLocalConfig } from '../../src/local/config.mts';
import { requestLogPaths, type RequestRecord } from '../../src/local/request-log.mts';
import { homeFigures, loadModelOptions, readWorkspace, savedRows, sortOptionsForTier, targetLabel, typedTarget } from '../../src/workspace/data.mts';
import { GATEWAY_LIST } from '../helpers/gateway-models.ts';
import { BASE, json, stubFetch } from '../helpers/fetch.ts';
import { ZAI_PLAN, modelsDevCatalog, saveCatalog } from '../helpers/catalog.ts';
import { cleanDirs, tenv } from '../helpers/env.ts';
import { INSTALLED, PLANS, plansEnv } from './helpers.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  cleanDirs();
});

const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const HOUR = 3_600_000;

function record(hoursAgo: number, extra: Partial<RequestRecord> = {}): RequestRecord {
  return {
    v: 2,
    at: new Date(NOW - hoursAgo * HOUR).toISOString(),
    id: `r${hoursAgo}`,
    run: 'run',
    phantom: '1.8.0',
    sensitivity: 'balanced',
    conversation: 'c',
    messages: 2,
    stream: true,
    picked: 'standard',
    reason: 'short',
    account: 'zai',
    model: 'glm-5.4',
    status: 200,
    outcome: 'ok',
    ms: { decide: 1, first_byte: 100, total: 1000 },
    tokens: { in: 1000, out: 500 },
    signals: {} as RequestRecord['signals'],
    ...extra,
  };
}

const figure = (figures: ReturnType<typeof homeFigures>, label: string) => figures.find((f) => f.label === label)!;

describe('the Home figures', () => {
  it('count only the last 24 hours: requests, tokens in and out, the share on Frontier and the median time', () => {
    const records = [
      record(1, { ms: { decide: 1, first_byte: 100, total: 1000 } }),
      record(2, { picked: 'frontier', ms: { decide: 1, first_byte: 100, total: 3000 }, tokens: { in: 600_000, out: 400_000 } }),
      record(3, { ms: { decide: 1, first_byte: 100, total: 2000 }, tokens: null }),
      record(4, { picked: 'frontier', ms: { decide: 1, first_byte: 100, total: 1500 } }),
      record(30, { picked: 'frontier', ms: { decide: 1, first_byte: 100, total: 90_000 } }),
    ];
    const env = plansEnv();
    const figures = homeFigures(PLANS, readWorkspace(env, INSTALLED).providers, records, NOW);
    expect(figure(figures, 'Requests').value).toBe('4');
    expect(figure(figures, 'Tokens').value).toBe('1.0M');
    expect(figure(figures, 'On Frontier').value).toBe('50%');
    expect(figure(figures, 'Latency').value).toBe('1.5 s');
  });

  it("name each tier's model and provider, and show dashes with no requests", () => {
    const env = plansEnv();
    const figures = homeFigures(PLANS, readWorkspace(env, INSTALLED).providers, [], NOW);
    expect(figure(figures, 'Standard')).toMatchObject({ value: 'glm-5.4', detail: 'Z.AI Coding Plan' });
    expect(figure(figures, 'Frontier')).toMatchObject({ value: 'anthropic/claude-sonnet-5.5', detail: 'Vercel AI Gateway' });
    expect(figure(figures, 'Requests').value).toBe('0');
    expect(figure(figures, 'Tokens').value).toBe('0');
    expect(figure(figures, 'On Frontier').value).toBe('–');
    expect(figure(figures, 'Latency').value).toBe('–');
  });

  it('write thousands with K', () => {
    const env = plansEnv();
    const figures = homeFigures(PLANS, readWorkspace(env, INSTALLED).providers, [record(1, { tokens: { in: 12_000, out: 400 } })], NOW);
    expect(figure(figures, 'Tokens').value).toBe('12.4K');
  });
});

describe('the Tiers rows as flag values', () => {
  it('are what phantom settings takes: account:model, the sensitivity, and Improve AI model on and off', () => {
    const config = { ...PLANS, sensitivity: 'strict' as const, improveAiModel: true };
    expect(savedRows(config)).toEqual({
      standard: 'zai:glm-5.4',
      frontier: 'gateway:anthropic/claude-sonnet-5.5',
      sensitivity: 'strict',
      'improve-ai-model': 'on',
    });
  });
});

describe('readWorkspace', () => {
  it('lists ChatGPT, Z.ai, the Gateway and Phantom AI before local.json exists, each agent and where it routes, and reads the request log', () => {
    const env = tenv({ NO_COLOR: '1' });
    const data = readWorkspace(env, INSTALLED, NOW);
    expect(data.providers.map((p) => p.kind)).toEqual(['openai-chatgpt', 'zai-coding-plan', 'vercel', 'phantom']);
    expect(data.saved).toEqual({ standard: '', frontier: '', sensitivity: 'balanced', 'improve-ai-model': 'off' });
    expect(data.configured).toBe(false);
    expect(data.agents).toEqual([
      { agent: 'pi', name: 'pi', installed: true, routesHere: false, starts: true },
      { agent: 'opencode', name: 'OpenCode', installed: false, routesHere: false, starts: true },
      { agent: 'claude', name: 'Claude Code', installed: true, routesHere: false, starts: true },
      { agent: 'codex', name: 'Codex', installed: false, routesHere: false, starts: true },
    ]);
    const log = requestLogPaths(env).current;
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, [record(1), record(100)].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const after = readWorkspace(env, INSTALLED, NOW);
    expect(after.usage['1'].requests).toBe(1);
    expect(after.usage['7'].requests).toBe(2);
    expect(after.usage['30'].requests).toBe(2);
    expect(after.providers.find((p) => p.name === 'zai')?.requests).toBe(1);
  });

  it('says the four agents route here once local.json is saved', () => {
    const data = readWorkspace(plansEnv(), INSTALLED, NOW);
    expect(data.configured).toBe(true);
    expect(data.agents.filter((agent) => agent.starts).every((agent) => agent.routesHere)).toBe(true);
  });

  it('lists a coding agent found on PATH under the four phantom starts, and leaves one that is not installed off the list', () => {
    const env = tenv({ NO_COLOR: '1' });
    const data = readWorkspace(env, (bin) => INSTALLED(bin) || bin === 'gemini', NOW);
    expect(data.agents.map((agent) => agent.agent)).toEqual(['pi', 'opencode', 'claude', 'codex', 'gemini']);
    expect(data.agents.at(-1)).toEqual({ agent: 'gemini', name: 'Gemini CLI', installed: true, routesHere: false, starts: false });
  });

  it('counts nothing when local.json turns the log off', () => {
    const env = plansEnv({}, { ...PLANS, log: false });
    const log = requestLogPaths(env).current;
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, JSON.stringify(record(1)) + '\n');
    expect(readWorkspace(env, INSTALLED, NOW).usage['1'].requests).toBe(0);
  });
});

describe('loadModelOptions', () => {
  it("lists each connected provider's chat models beside its name, and says which list could not be read", async () => {
    const env = plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder' });
    saveCatalog(env, modelsDevCatalog(ZAI_PLAN));
    stubFetch((url) => {
      if (url === 'https://ai-gateway.vercel.sh/v1/models') return json(GATEWAY_LIST);
      throw new Error(`unexpected fetch ${url}`);
    });
    const models = await loadModelOptions(env, readWorkspace(env, INSTALLED).providers);
    expect(models.status).toBe('ready');
    if (models.status !== 'ready') return;
    expect(models.options.map((o) => o.value)).toEqual([
      'zai:glm-5.4',
      'zai:glm-5.3',
      'zai:glm-5.3-flash',
      'gateway:deepseek/deepseek-v4.1-flash-1017',
      'gateway:deepseek/deepseek-v4.1-flash-1017-fast',
      'gateway:anthropic/claude-sonnet-5.5',
      'gateway:anthropic/claude-sonnet-5.5-batch',
    ]);
    expect(models.problems).toEqual([]);

    stubFetch(() => json({ error: { code: 'down' } }, 500));
    const failed = await loadModelOptions(env, readWorkspace(env, INSTALLED).providers);
    expect(failed.status === 'ready' && failed.options.every((o) => o.value.startsWith('zai:'))).toBe(true);
    expect(failed.status === 'ready' && failed.problems.length).toBe(1);
  });

  it('skips providers that are not connected', async () => {
    const env = plansEnv({ ZAI_API_KEY: '' });
    writeLocalConfig(env, PLANS);
    const models = await loadModelOptions(env, readWorkspace(env, INSTALLED).providers);
    expect(models).toEqual({ status: 'ready', options: [], problems: [] });
  });
});

describe('the Phantom AI models of the dropdowns', () => {
  const PHANTOM_LIST = [
    { id: 'anthropic/claude-haiku-5.5', kind: 'chat', zdr: true, capabilities: [] },
    { id: 'phantom:private', kind: 'chat', zdr: true, capabilities: [] },
    { id: 'quiverai/arrow-2.5', kind: 'chat', free: true, capabilities: [] },
    { id: 'phantom', kind: 'chat', capabilities: [] },
    { id: 'openai/gpt-6.3-astra', kind: 'chat', capabilities: [] },
    { id: 'phantom:free', kind: 'chat', free: true, capabilities: [] },
    { id: 'openai/text-embedding-3-small', kind: 'embedding', zdr: true, capabilities: [] },
  ];

  function signedInEnv() {
    const env = plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder' });
    savePhantomSignIn(env, 'sk-phantom-planted-sign-in', env.PHANTOM_BASE_URL);
    saveCatalog(env, modelsDevCatalog(ZAI_PLAN));
    return env;
  }

  it('puts phantom, phantom:free and phantom:zdr first, ahead of every account, and tags the other models ZDR or free', async () => {
    const env = signedInEnv();
    stubFetch((url) => {
      if (url === 'https://ai-gateway.vercel.sh/v1/models') return json(GATEWAY_LIST);
      if (url === `${BASE}/models`) return json({ data: PHANTOM_LIST });
      throw new Error(`unexpected fetch ${url}`);
    });
    const models = await loadModelOptions(env, readWorkspace(env, INSTALLED).providers);
    if (models.status !== 'ready') throw new Error('models did not load');
    expect(models.options.slice(0, 3)).toEqual([
      { value: 'phantom:phantom', label: 'phantom', hint: 'Phantom AI · picks a model for each task', phantomAi: { zdr: false, free: false } },
      { value: 'phantom:phantom:free', label: 'phantom:free', hint: 'Phantom AI · free models only', phantomAi: { zdr: false, free: true } },
      { value: 'phantom:phantom:private', label: 'phantom:zdr', hint: 'Phantom AI · ZDR models only: no prompts or answers kept', phantomAi: { zdr: true, free: false } },
    ]);
    const phantom = models.options.filter((o) => o.value.startsWith('phantom:')).slice(3);
    expect(phantom).toEqual([
      { value: 'phantom:anthropic/claude-haiku-5.5', label: 'anthropic/claude-haiku-5.5', hint: 'Phantom AI · ZDR', phantomAi: { zdr: true, free: false } },
      { value: 'phantom:quiverai/arrow-2.5', label: 'quiverai/arrow-2.5', hint: 'Phantom AI · free', phantomAi: { zdr: false, free: true } },
      { value: 'phantom:openai/gpt-6.3-astra', label: 'openai/gpt-6.3-astra', hint: 'Phantom AI', phantomAi: { zdr: false, free: false } },
    ]);
    expect(models.options.filter((o) => !o.value.startsWith('phantom:')).every((o) => o.phantomAi === undefined)).toBe(true);
    expect(models.options.map((o) => o.value)).not.toContain('phantom:openai/text-embedding-3-small');
  });

  it('shows a router by its short name, as targetLabel does, and any other model as it is', () => {
    const providers = readWorkspace(signedInEnv(), INSTALLED).providers;
    expect(targetLabel('phantom:phantom', providers)).toBe('phantom · Phantom AI');
    expect(targetLabel('phantom:phantom:free', providers)).toBe('phantom:free · Phantom AI');
    expect(targetLabel('phantom:phantom:private', providers)).toBe('phantom:zdr · Phantom AI');
    expect(targetLabel('phantom:anthropic/claude-haiku-5.5', providers)).toBe('anthropic/claude-haiku-5.5 · Phantom AI');
    expect(targetLabel('zai:phantom', providers)).toBe('phantom · Z.AI Coding Plan');
  });

  it('typedTarget takes account:model on a connected account, and for Phantom AI the three names or a vendor/model id', () => {
    const providers = readWorkspace(signedInEnv(), INSTALLED).providers;
    expect(typedTarget('phantom:zdr', providers)).toBe('phantom:phantom:private');
    expect(typedTarget('phantom:free', providers)).toBe('phantom:phantom:free');
    expect(typedTarget('phantom', providers)).toBe('phantom:phantom');
    expect(typedTarget('phantom:phantom:private', providers)).toBe('phantom:phantom:private');
    expect(typedTarget('phantom:openai/gpt-6.3-astra', providers)).toBe('phantom:openai/gpt-6.3-astra');
    expect(typedTarget('zai:glm-5.3', providers)).toBe('zai:glm-5.3');
    for (const refused of ['phantom:nope', 'phantom:phantom:zdr', 'zai', 'zai:', ':glm-5.3', 'nowhere:model']) expect(typedTarget(refused, providers)).toBeNull();
  });

  it('typedTarget takes nothing on a Phantom AI account that is not signed in', () => {
    const env = plansEnv();
    expect(typedTarget('phantom:zdr', readWorkspace(env, INSTALLED).providers)).toBeNull();
  });
});

describe('readWorkspace: Phantom AI', () => {
  const phantomRow = (env: ReturnType<typeof tenv>) => readWorkspace(env, INSTALLED, NOW).providers.find((p) => p.kind === 'phantom')!;

  it('is not signed in until phantom login saves a key, and never holds that key', () => {
    const savedKey = 'sk-phantom-saved-key-must-stay-hidden';
    const env = tenv({ NO_COLOR: '1' });
    expect(phantomRow(env)).toMatchObject({ hasKey: false, from: null, state: { ready: false, word: 'not signed in' } });
    savePhantomSignIn(env, savedKey, env.PHANTOM_BASE_URL);
    expect(phantomRow(env)).toMatchObject({ hasKey: true, from: 'browser sign-in', state: { ready: true, word: 'signed in' } });
    expect(JSON.stringify(readWorkspace(env, INSTALLED, NOW))).not.toContain(savedKey);
  });

  it('is not signed in for a key set in the environment, which phantom login does not save', () => {
    const env = tenv({ NO_COLOR: '1', PHANTOM_API_KEY: 'sk-phantom-from-the-environment' });
    expect(phantomRow(env)).toMatchObject({ hasKey: false, state: { ready: false, word: 'not signed in' } });
  });

  it('is not signed in for a sign-in saved against another server', () => {
    const env = tenv({ NO_COLOR: '1' });
    savePhantomSignIn(env, 'sk-phantom-saved-elsewhere', 'https://other.test/v1');
    expect(phantomRow(env)).toMatchObject({ hasKey: true, state: { ready: false, word: 'not signed in' } });
  });

  it('sortOptionsForTier puts Phantom routers first and sorts cheap/fast models ahead for Standard and flagship ahead for Frontier', () => {
    const opts = [
      { value: 'anthropic:claude-opus-4', label: 'claude-opus-4', hint: 'Anthropic' },
      { value: 'phantom:phantom', label: 'phantom', hint: 'Phantom AI', phantomAi: { zdr: false, free: false } },
      { value: 'openai:gpt-4.1-mini', label: 'gpt-4.1-mini', hint: 'OpenAI' },
      { value: 'anthropic:claude-haiku-4', label: 'claude-haiku-4', hint: 'Anthropic' },
      { value: 'phantom:phantom:free', label: 'phantom:free', hint: 'Phantom AI', phantomAi: { zdr: false, free: true } },
    ];
    expect(sortOptionsForTier(opts, 'standard').map((o) => o.label)).toEqual(['phantom', 'phantom:free', 'gpt-4.1-mini', 'claude-haiku-4', 'claude-opus-4']);
    expect(sortOptionsForTier(opts, 'frontier').map((o) => o.label)).toEqual(['phantom', 'phantom:free', 'claude-opus-4', 'gpt-4.1-mini', 'claude-haiku-4']);
  });
});
