import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { writeLocalConfig } from '../../src/local/config.mts';
import { requestLogPaths, type RequestRecord } from '../../src/local/request-log.mts';
import { homeFigures, loadModelOptions, readWorkspace, savedRows, sortOptionsForTier, targetLabel, typedTarget, type HomeFigures } from '../../src/workspace/data.mts';
import { GATEWAY_LIST } from '../helpers/gateway-models.ts';
import { json, stubFetch } from '../helpers/fetch.ts';
import { ZAI_PLAN, modelsDevCatalog, saveCatalog } from '../helpers/catalog.ts';
import { cleanDirs, tenv } from '../helpers/env.ts';
import { saveMadeKey } from '../helpers/old-keys.ts';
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

const figure = (figures: HomeFigures, label: string) => figures.stats.find((f) => f.label === label)!;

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
    expect(figure(figures, 'Tokens')).toMatchObject({value:'1.0M',detail:'3/4 measured'});
    expect(figure(figures, 'On Frontier').value).toBe('50%');
    expect(figure(figures, 'Latency').value).toBe('1.5 s');
  });

  it("name each tier's model and provider, and show dashes with no requests", () => {
    const env = plansEnv();
    const figures = homeFigures(PLANS, readWorkspace(env, INSTALLED).providers, [], NOW);
    expect(figures.tiers).toEqual({
      standard: { label: 'Standard', value: 'glm-5.4', detail: 'Z.AI Coding Plan' },
      frontier: { label: 'Frontier', value: 'anthropic/claude-sonnet-5.5', detail: 'Vercel AI Gateway' },
    });
    expect(figure(figures, 'Requests').value).toBe('0');
    expect(figure(figures, 'Tokens').value).toBe('–');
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
  it('lists ChatGPT, Z.ai and the Gateway before local.json exists, each agent and where it routes, and reads the request log', () => {
    const env = tenv({ NO_COLOR: '1' });
    const data = readWorkspace(env, INSTALLED, NOW);
    expect(data.providers.map((p) => p.kind)).toEqual(['openai-chatgpt', 'zai-coding-plan', 'vercel']);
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

describe('the model names of the dropdowns', () => {
  it('targetLabel names the model and its provider', () => {
    const providers = readWorkspace(plansEnv(), INSTALLED).providers;
    expect(targetLabel('zai:glm-5.4', providers)).toBe('glm-5.4 · Z.AI Coding Plan');
    expect(targetLabel('zai:phantom', providers)).toBe('phantom · Z.AI Coding Plan');
  });

  it('typedTarget takes account:model on a connected account, and refuses an account that is not connected or a model that looks like a key', () => {
    const providers = readWorkspace(plansEnv(), INSTALLED).providers;
    expect(typedTarget('zai:glm-5.3', providers)).toBe('zai:glm-5.3');
    for (const refused of ['phantom:phantom', 'phantom:zdr', 'zai', 'zai:', ':glm-5.3', 'nowhere:model', 'zai:sk-planted-key-looking-model-0123456789']) {
      expect(typedTarget(refused, providers), refused).toBeNull();
    }
  });
});

describe('readWorkspace and the PHANTOM key', () => {
  it('lists no PHANTOM provider and never holds the PHANTOM key this computer saved', () => {
    const savedKey = 'sk-phantom-saved-key-must-stay-hidden';
    const env = tenv({ NO_COLOR: '1' });
    saveMadeKey(env, savedKey);
    const data = readWorkspace(env, INSTALLED, NOW);
    expect(data.providers.map((p) => p.kind)).not.toContain('phantom');
    expect(JSON.stringify(data)).not.toContain(savedKey);
  });
});

describe('sortOptionsForTier', () => {
  it('sorts cheap and fast models ahead for Standard and flagship ahead for Frontier', () => {
    const opts = [
      { value: 'anthropic:claude-opus-4', label: 'claude-opus-4', hint: 'Anthropic' },
      { value: 'openai:gpt-4.1-mini', label: 'gpt-4.1-mini', hint: 'OpenAI' },
      { value: 'anthropic:claude-haiku-4', label: 'claude-haiku-4', hint: 'Anthropic' },
    ];
    expect(sortOptionsForTier(opts, 'standard').map((o) => o.label)).toEqual(['gpt-4.1-mini', 'claude-haiku-4', 'claude-opus-4']);
    expect(sortOptionsForTier(opts, 'frontier').map((o) => o.label)).toEqual(['claude-opus-4', 'gpt-4.1-mini', 'claude-haiku-4']);
    expect(sortOptionsForTier(opts, 'sensitivity')).toBe(opts);
  });
});

it('labels the last run at the report time and ignores a future clock', async () => {
  const {rememberAgentRun}=await import('../../src/agents/last-run.mts');
  const env=plansEnv();
  rememberAgentRun(env,'pi',new Date(NOW));
  for(const [offset,ago] of [[0,'0s ago'],[60000,'1m ago'],[HOUR,'1h ago'],[24*HOUR,'1d ago']] as const){
    expect(readWorkspace(env,INSTALLED,NOW+offset).lastRun).toEqual({agent:'pi',ago});
  }
  expect(readWorkspace(env,INSTALLED,NOW-1).lastRun).toBeNull();
});
