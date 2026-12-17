import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import path from 'node:path';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { tenv, cli, cleanDirs } from '../helpers/env.ts';
import { startFakeOpenAI, routeFetch, signIn, type FakeOpenAI } from '../helpers/fake-openai.ts';
import { localConfigPath, writeLocalConfig } from '../../src/local/config.mts';
import { STARTER } from '../helpers/fixtures.ts';
import { makePrivateFolder, stateDir } from '../../src/core/state.mts';
import { GATEWAY_LIST } from '../helpers/gateway-models.ts';
import { PROVIDER_GROUPS, saveCatalog } from '../helpers/catalog.ts';

const realFetch = globalThis.fetch;
const GATEWAY_KEY = 'planted-gateway-placeholder';
const ZAI_KEY = 'zai_planted_99';

let fake: FakeOpenAI;
let gatewayUp: boolean;
let whileListing: () => void;

beforeEach(async () => {
  fake = await startFakeOpenAI();
  gatewayUp = true;
  whileListing = () => {};
  routeFetch(fake, realFetch, (url) => {
    if (url === 'https://ai-gateway.vercel.sh/v1/models') {
      whileListing();
      return gatewayUp ? new Response(JSON.stringify(GATEWAY_LIST), { headers: { 'content-type': 'application/json' } }) : new Response('down', { status: 503 });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await fake.close();
  cleanDirs();
});

const saved = (env: Record<string, string | undefined>) => JSON.parse(readFileSync(localConfigPath(env), 'utf8'));

const gatewayTiers = <E extends Record<string, string | undefined>>(env: E): E => {
  writeLocalConfig(env, STARTER);
  return env;
};

const DAILY = ['--standard', 'zai:glm-5.4', '--frontier', 'chatgpt:gpt-6.1-sol'];

const DAILY_FILE = {
  log: true,
  sensitivity: 'balanced',
  improveAiModel: false,
  accounts: {
    zai: { kind: 'zai-coding-plan', key: { from: 'env', name: 'ZHIPU_API_KEY' }, host: 'https://api.z.ai' },
    chatgpt: { kind: 'openai-chatgpt' },
  },
  tiers: {
    standard: { account: 'zai', model: 'glm-5.4' },
    frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' },
  },
};

describe('phantom settings, with tier flags', () => {
  it("writes Connor's daily setup: each account it names is added under its usual name, with no key in the file", async () => {
    const env = tenv({ AI_GATEWAY_API_KEY: GATEWAY_KEY, ZHIPU_API_KEY: ZAI_KEY });
    await signIn(env, fake, realFetch);
    const r = await cli(['settings', ...DAILY, '--json'], env);
    expect(r.code).toBe(0);
    expect(saved(env)).toEqual(DAILY_FILE);
    expect(statSync(localConfigPath(env)).mode & 0o777).toBe(0o600);
    const text = readFileSync(localConfigPath(env), 'utf8') + r.out + r.err;
    for (const secret of [GATEWAY_KEY, ZAI_KEY, ...fake.issued.access, ...fake.issued.refresh]) expect(text).not.toContain(secret);
    expect(r.json()).toMatchObject({ file: localConfigPath(env), tiers: DAILY_FILE.tiers });
  });

  it('keeps log and the accounts already in local.json, and a tier no flag names, and drops an old file\'s mode', async () => {
    const env = tenv({ AI_GATEWAY_API_KEY: GATEWAY_KEY });
    makePrivateFolder(env, stateDir(env));
    writeFileSync(
      localConfigPath(env),
      JSON.stringify({
        mode: 'route',
        log: false,
        accounts: { gw: { kind: 'gateway', keyEnv: 'MY_GATEWAY_KEY' } },
        tiers: { standard: { account: 'gw', model: 'deepseek/deepseek-v4.1-flash-1017' }, frontier: { account: 'gw', model: 'anthropic/claude-sonnet-5.5' } },
      }),
    );
    const r = await cli(['settings', '--frontier', 'gw:anthropic/claude-sonnet-5.5-batch'], env);
    expect(r.code).toBe(0);
    expect(saved(env)).toEqual({
      log: false,
      sensitivity: 'balanced',
      improveAiModel: false,
      accounts: { gw: { kind: 'vercel', key: { from: 'env', name: 'MY_GATEWAY_KEY' } } },
      tiers: {
        standard: { account: 'gw', model: 'deepseek/deepseek-v4.1-flash-1017' },
        frontier: { account: 'gw', model: 'anthropic/claude-sonnet-5.5-batch' },
      },
    });
  });

  it('keeps a change another terminal saved while the models were being checked', async () => {
    const env = gatewayTiers(tenv({ AI_GATEWAY_API_KEY: GATEWAY_KEY }));
    await cli(['settings', '--standard', 'gateway:anthropic/claude-sonnet-5.5'], env);
    whileListing = () => {
      const other = saved(env);
      writeFileSync(localConfigPath(env), JSON.stringify({ ...other, log: false, tiers: { ...other.tiers, frontier: { account: 'gateway', model: 'anthropic/claude-sonnet-5.5-batch' } } }));
    };
    expect((await cli(['settings', '--standard', 'gateway:deepseek/deepseek-v4.1-flash-1017'], env)).code).toBe(0);
    expect(saved(env)).toMatchObject({
      log: false,
      tiers: { standard: { account: 'gateway', model: 'deepseek/deepseek-v4.1-flash-1017' }, frontier: { account: 'gateway', model: 'anthropic/claude-sonnet-5.5-batch' } },
    });
  });

  it("refuses a model the account's live list does not have, and points at phantom settings models", async () => {
    const env = gatewayTiers(tenv({ AI_GATEWAY_API_KEY: GATEWAY_KEY }));
    const r = await cli(['settings', '--standard', 'gateway:deepseek/deepseek-v9'], env);
    expect(r.code).toBe(1);
    expect(r.error().message).toMatch(/gateway has no model "deepseek\/deepseek-v9"\. phantom settings models gateway lists them\./);
  });

  it('takes a hidden id the account still lists (a ChatGPT model not shown in pickers)', async () => {
    const env = gatewayTiers(tenv());
    await signIn(env, fake, realFetch);
    const r = await cli(['settings', '--frontier', 'chatgpt:gpt-internal-eval'], env);
    expect(r.code).toBe(0);
    expect(saved(env).tiers.frontier).toEqual({ account: 'chatgpt', model: 'gpt-internal-eval' });
  });

  it("warns, and writes anyway, when the list isn't there: the Gateway is down, the id isn't in models.dev's list for Z.ai, or ChatGPT isn't signed in", async () => {
    const env = tenv({ AI_GATEWAY_API_KEY: GATEWAY_KEY, ZAI_API_KEY: ZAI_KEY });
    gatewayUp = false;
    const r = await cli(['settings', '--standard', 'zai:glm-6-preview', '--frontier', 'chatgpt:gpt-6.1-sol'], env);
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/glm-6-preview is not in models\.dev's list for the Z\.AI Coding Plan; it is written as typed\./);
    expect(r.err).toMatch(/Could not check gpt-6\.1-sol on chatgpt: Not signed in with ChatGPT/);
    expect(saved(env).tiers.standard).toEqual({ account: 'zai', model: 'glm-6-preview' });
    const gateway = await cli(['config', '--standard', 'gateway:anthropic/claude-sonnet-5.5'], env);
    expect(gateway.code).toBe(0);
    expect(gateway.err).toMatch(/Could not check anthropic\/claude-sonnet-5\.5 on gateway: the Gateway answered 503/);
    expect(saved(env).tiers.standard).toEqual({ account: 'gateway', model: 'anthropic/claude-sonnet-5.5' });
  });

  it('refuses what local.json would refuse, naming the flag', async () => {
    const env = gatewayTiers(tenv());
    expect((await cli(['settings', '--standard', 'glm-5.4'], env)).error().message).toMatch(/--standard needs an account and a model, such as zai:glm-5\.4/);
    expect((await cli(['settings', '--standard', 'nope:glm-5.4'], env)).error()).toMatchObject({
      code: 'local_setup_usage',
      message: expect.stringContaining('--standard names account "nope"'),
    });
    expect((await cli(['settings', '--standard', 'gateway:claude'], env)).error().code).toBe('local_setup_model');
  });

  it('a key pasted where a model or an account goes is refused, never printed and never saved', async () => {
    const OPENAI_PASTED = 'sk-proj-planted0placeholder0openai9';
    const GATEWAY_PASTED = 'vck_live_4f9a0c1b2d3e4f5a6b7c8d9e';
    const env = gatewayTiers(tenv({ AI_GATEWAY_API_KEY: GATEWAY_KEY }));
    await cli(['settings', '--frontier', 'gateway:anthropic/claude-sonnet-5.5'], env);
    const before = readFileSync(localConfigPath(env), 'utf8');
    for (const argv of [
      ['--frontier', `chatgpt:${OPENAI_PASTED}`],
      ['--standard', `zai:${OPENAI_PASTED}`],
      ['--standard', `${GATEWAY_PASTED}:glm-5.4`],
    ]) {
      const r = await cli(['settings', ...argv], env);
      expect(r.code).toBe(1);
      expect(r.out + r.err).not.toContain(OPENAI_PASTED);
      expect(r.out + r.err).not.toContain(GATEWAY_PASTED);
    }
    expect(readFileSync(localConfigPath(env), 'utf8')).toBe(before);
  });

  it('an account named like a key in local.json is masked in what the tier flags print', async () => {
    const pasted = 'vck_live_4f9a0c1b2d3e4f5a6b7c8d9e';
    const env = tenv({ AI_GATEWAY_API_KEY: GATEWAY_KEY });
    makePrivateFolder(env, stateDir(env));
    const gateway = { kind: 'gateway', key: { from: 'env', name: 'AI_GATEWAY_API_KEY' } };
    const tier = { account: pasted, model: 'anthropic/claude-sonnet-5.5' };
    writeFileSync(localConfigPath(env), JSON.stringify({ accounts: { [pasted]: gateway }, tiers: { standard: tier, frontier: tier } }));
    const missing = await cli(['settings', '--standard', `${pasted}:deepseek/deepseek-v9`], env);
    expect(missing.error().message).toMatch(/vck_\*\*\*\* has no model "deepseek\/deepseek-v9"/);
    gatewayUp = false;
    const unchecked = await cli(['settings', '--standard', `${pasted}:deepseek/deepseek-v9`, '--table'], env);
    expect(unchecked.err).toMatch(/Could not check deepseek\/deepseek-v9 on vck_\*\*\*\*/);
    expect(unchecked.out).toMatch(/Standard: deepseek\/deepseek-v9 on vck_\*\*\*\*/);
    const noKey = await cli(['settings', '--standard', `${pasted}:deepseek/deepseek-v9`, '--table'], { ...env, AI_GATEWAY_API_KEY: undefined });
    expect(noKey.err).toMatch(/vck_\*\*\*\*: AI_GATEWAY_API_KEY is not set in this shell/);
    for (const r of [missing, unchecked, noKey]) expect(r.out + r.err).not.toContain(pasted);
  });

  it('with no flags and no terminal: says to use the flags', async () => {
    const r = await cli(['config'], tenv());
    expect(r.code).toBe(1);
    expect(r.error().message).toMatch(/In a script, set tiers with --standard/);
  });
});

describe('phantom settings --improve-ai-model and --sensitivity', () => {
  const traceFolder = (env: Record<string, string | undefined>) => path.join(stateDir(env), 'local', 'traces');
  const signedIn = (extra: Record<string, string> = {}) => tenv({ PHANTOM_API_KEY: 'sk-phantom-planted-improve-ai-model', ...extra });

  it('--improve-ai-model on saves it and prints where traces go, how to turn it off and how to delete them', async () => {
    const env = signedIn();
    const r = await cli(['settings', '--improve-ai-model', 'on', '--table'], env);
    expect(r.code).toBe(0);
    expect(saved(env).improveAiModel).toBe(true);
    expect(r.out).toContain(traceFolder(env));
    expect(r.out).toContain('phantom settings --improve-ai-model off');
    expect(r.out).toContain('phantom settings shared-traces delete');
    expect(r.err).not.toMatch(/Could not check/);
  });

  it('--improve-ai-model on stops before writing without a Phantom sign-in', async () => {
    const env = tenv();
    const r = await cli(['settings', '--improve-ai-model', 'on'], env);
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('improve_ai_model_needs_sign_in');
    expect(r.error().message).toMatch(/phantom login/);
    expect(() => statSync(localConfigPath(env))).toThrow();
  });

  it('--improve-ai-model off saves it and prints how to delete what was shared', async () => {
    const env = signedIn();
    await cli(['settings', '--improve-ai-model', 'on'], env);
    const r = await cli(['settings', '--improve-ai-model', 'off', '--json'], env);
    expect(r.code).toBe(0);
    expect(saved(env).improveAiModel).toBe(false);
    expect(r.json()).toMatchObject({ improve_ai_model: false, traces_folder: traceFolder(env) });
  });

  it('--sensitivity sets how soon the router moves a task up, and keeps the tiers', async () => {
    const env = gatewayTiers(tenv());
    const r = await cli(['settings', '--sensitivity', 'strict', '--json'], env);
    expect(r.code).toBe(0);
    expect(saved(env)).toMatchObject({ sensitivity: 'strict', tiers: { standard: { account: 'gateway' } } });
    expect(r.json()).toMatchObject({ sensitivity: 'strict' });
  });

  it('writes no tiers before any are chosen, and takes the first tiers only as a pair', async () => {
    const env = tenv();
    const r = await cli(['settings', '--sensitivity', 'strict', '--json'], env);
    expect(r.code).toBe(0);
    expect(saved(env)).toEqual({ log: true, sensitivity: 'strict', improveAiModel: false, accounts: {} });
    expect(r.json()).toMatchObject({ sensitivity: 'strict', tiers: null });
    const one = await cli(['settings', '--standard', 'zai:glm-5.4', '--json'], env);
    expect(one.error()).toMatchObject({ code: 'local_setup_usage', message: expect.stringContaining('give --standard and --frontier together') });
    expect(saved(env).tiers).toBeUndefined();
  });

  it('refuses a value it does not know, and writes nothing', async () => {
    const env = signedIn();
    for (const argv of [['--improve-ai-model', 'maybe'], ['--improve-ai-model'], ['--log', 'maybe'], ['--sensitivity', 'loud']]) {
      const r = await cli(['settings', ...argv, '--json'], env);
      expect(r.code).toBe(1);
      expect(r.error().code).toBe('local_setup_usage');
    }
    for (const argv of [['--traces', 'on'], ['--telemetry', 'on']]) {
      const r = await cli(['settings', ...argv, '--json'], env);
      expect(r.code).toBe(1);
      expect(r.error().code).toBe('unknown_flag');
    }
    expect(() => statSync(localConfigPath(env))).toThrow();
  });

  it('sets --log on and off without requiring tiers', async () => {
    const env = tenv();
    const off = await cli(['settings', '--log', 'off', '--json'], env);
    expect(off.code, off.err).toBe(0);
    expect(saved(env).log).toBe(false);
    expect(off.json()).toMatchObject({ log: false });
    const on = await cli(['settings', '--log', 'on', '--json'], env);
    expect(on.code, on.err).toBe(0);
    expect(saved(env).log).toBe(true);
  });
});

describe('phantom settings, with a tier on any catalog provider', () => {
  const catalogEnv = (extra: Record<string, string> = {}) => {
    const env = tenv(extra);
    saveCatalog(env, PROVIDER_GROUPS);
    return env;
  };

  it("a new account reads its key from the first name in the provider's keyEnv list", async () => {
    const env = gatewayTiers(catalogEnv({ DEEPSEEK_API_KEY: 'planted-deepseek-placeholder' }));
    const r = await cli(['settings', '--standard', 'deepseek:deepseek-v4-flash'], env);
    expect(r.code, r.err).toBe(0);
    expect(saved(env).accounts.deepseek).toEqual({ kind: 'deepseek', key: { from: 'env', name: 'DEEPSEEK_API_KEY' }, host: 'https://api.deepseek.com' });
    expect(saved(env).tiers.standard).toEqual({ account: 'deepseek', model: 'deepseek-v4-flash' });
    expect(readFileSync(localConfigPath(env), 'utf8') + r.out + r.err).not.toContain('planted-deepseek');
  });

  it('starts with no key source when another account already reads that variable, or the name is no variable name', async () => {
    const env = gatewayTiers(catalogEnv());
    expect((await cli(['settings', '--standard', 'zai:glm-5.4'], env)).code).toBe(0);
    expect(saved(env).accounts.zai).toEqual({ kind: 'zai-coding-plan', key: { from: 'env', name: 'ZHIPU_API_KEY' }, host: 'https://api.z.ai' });
    const r = await cli(['settings', '--standard', 'zai-api:glm-5.4', '--frontier', '302ai:some-model'], env);
    expect(r.code, r.err).toBe(0);
    expect(saved(env).accounts['zai-api']).toEqual({ kind: 'zai', key: null, host: 'https://api.z.ai' });
    expect(saved(env).accounts['302ai']).toEqual({ kind: '302ai', key: null, host: 'https://api.302.ai' });
    expect(r.err).toContain('phantom settings key set zai-api');
  });

  it("refuses a model that doesn't speak Chat Completions, and a provider phantom can't reach, leaving local.json as it was", async () => {
    const env = gatewayTiers(catalogEnv({ OPENAI_API_KEY: 'planted-openai-placeholder' }));
    expect((await cli(['settings', '--standard', 'openai:gpt-chat'], env)).code).toBe(0);
    const before = readFileSync(localConfigPath(env), 'utf8');
    for (const [flag, code] of [
      ['openai:gpt-5-pro', 'local_model_api'],
      ['azure:gpt-x', 'local_provider_address'],
      ['github-copilot:gpt-copilot', 'local_provider_plan'],
      ['perplexity-agent:sonar-agent', 'local_provider_api'],
    ]) {
      const r = await cli(['settings', '--frontier', flag], env);
      expect(r.code, flag).toBe(1);
      expect(r.error().code, flag).toBe(code);
      expect(readFileSync(localConfigPath(env), 'utf8'), flag).toBe(before);
    }
  });
});
