import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { accountStillNeeds, readAccounts } from '../../src/cli/accounts.mts';
import { scriptedKeys } from '../helpers/scripted-keys.ts';
import { writeSecret } from '../../src/core/secrets.mts';
import { PLAN_SCOPE, saveCredentials, type Credentials } from '../../src/chatgpt/session.mts';
import { localConfigPath, readLocalConfig, writeLocalConfig, type LocalConfig } from '../../src/local/config.mts';
import { STARTER } from '../helpers/fixtures.ts';
import { askKey, savedKeyPath } from '../../src/local/keys.mts';
import { GATEWAY_LIST } from '../helpers/gateway-models.ts';
import { stubFetch, json } from '../helpers/fetch.ts';
import { cleanDirs, cli, tenv, withStdin, type Env } from '../helpers/env.ts';

const realFetch = globalThis.fetch;

const PLANS: LocalConfig = {
  log: true,
  sensitivity: 'balanced',
  improveAiModel: false,
  accounts: {
    zai: { provider: 'zai-coding-plan', signIn: { from: 'env', name: 'ZAI_API_KEY' }, host: null },
    gateway: { provider: 'vercel', signIn: { from: 'saved' }, host: null },
    chatgpt: { provider: 'openai-chatgpt', signIn: { plan: 'chatgpt' } },
  },
  tiers: {
    standard: { account: 'zai', model: 'glm-5.4' },
    frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' },
  },
};

beforeEach(() => {
  cleanDirs();
  stubFetch((url) => {
    if (url === 'https://ai-gateway.vercel.sh/v1/models') return json(GATEWAY_LIST);
    throw new Error(`unexpected fetch ${url}`);
  });
});
afterEach(() => {
  globalThis.fetch = realFetch;
  cleanDirs();
});

describe('phantom settings chatgpt', () => {
  it('takes only login or logout', async () => {
    expect((await cli(['settings', 'chatgpt', 'status'], tenv())).error().code).toBe('config_usage');
  });
});

describe('phantom settings for scripts', () => {
  it('the tier flags write local.json, adding each account under its usual name, with no key', async () => {
    const env = tenv({ ZHIPU_API_KEY: 'planted-zai-flag-placeholder' });
    const r = await cli(['settings', '--standard', 'zai:glm-5.4', '--frontier', 'gateway:deepseek/deepseek-v4.1-flash-1017', '--json'], env);
    expect(r.code, r.err).toBe(0);
    expect(readLocalConfig(env)).toEqual({
      ...STARTER,
      accounts: { ...STARTER.accounts, zai: { provider: 'zai-coding-plan', signIn: { from: 'env', name: 'ZHIPU_API_KEY' }, host: 'https://api.z.ai' } },
      tiers: {
        standard: { account: 'zai', model: 'glm-5.4' },
        frontier: { account: 'gateway', model: 'deepseek/deepseek-v4.1-flash-1017' },
      },
    });
    expect(readFileSync(localConfigPath(env), 'utf8') + r.out + r.err).not.toContain('planted-zai-flag');
  });

  it('a tier set while another process changed local.json keeps that change', async () => {
    const env = tenv({ NO_COLOR: '1' });
    writeLocalConfig(env, PLANS);
    const elsewhere: LocalConfig = { ...PLANS, accounts: { ...PLANS.accounts, zai: { provider: 'zai-coding-plan', signIn: { from: 'keychain', service: 'zai-item' }, host: null } } };
    stubFetch((url) => {
      if (url === 'https://ai-gateway.vercel.sh/v1/models') {
        writeLocalConfig(env, elsewhere);
        return json(GATEWAY_LIST);
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    expect((await cli(['settings', '--frontier', 'gateway:deepseek/deepseek-v4.1-flash-1017'], env)).code).toBe(0);
    expect(readLocalConfig(env)).toEqual({
      ...elsewhere,
      tiers: { ...PLANS.tiers, frontier: { account: 'gateway', model: 'deepseek/deepseek-v4.1-flash-1017' } },
    });
  });

  it('--mode is an unknown flag, and writes nothing', async () => {
    const env = tenv();
    for (const mode of ['route', 'shadow']) {
      const r = await cli(['settings', '--mode', mode], env);
      expect(r.code).toBe(1);
      expect(r.error().code).toBe('unknown_flag');
    }
    expect(existsSync(localConfigPath(env))).toBe(false);
  });

  it('a local.json an older phantom wrote with "mode": "route" loads, and the next write leaves the mode out', async () => {
    const env = tenv();
    writeLocalConfig(env, STARTER);
    writeFileSync(localConfigPath(env), JSON.stringify({ mode: 'route', ...JSON.parse(readFileSync(localConfigPath(env), 'utf8')) }));
    expect((await cli(['settings', 'show', '--json'], env)).code).toBe(0);
    expect((await cli(['settings', '--frontier', 'gateway:deepseek/deepseek-v4.1-flash-1017'], env)).code).toBe(0);
    expect(JSON.parse(readFileSync(localConfigPath(env), 'utf8'))).not.toHaveProperty('mode');
  });

  it('a tier flag naming a model the account lacks changes nothing', async () => {
    const env = tenv();
    writeLocalConfig(env, STARTER);
    const r = await cli(['settings', '--standard', 'gateway:fake/not-listed'], env);
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('local_setup_model');
    expect(readLocalConfig(env)).toEqual(STARTER);
  });

  it('without a terminal and with nothing to set, says how to script it instead of guessing', async () => {
    const r = await cli(['config'], tenv());
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('config_usage');
  });

  it('key set, show and key rm keep the key out of every output and out of local.json', async () => {
    const env = tenv({ PHANTOM_KEYCHAIN: '0' });
    const key = 'planted-zai-key-placeholder';
    const set = await withStdin(key, () => cli(['settings', 'key', 'set', 'zai', '--stdin', '--json'], env));
    expect(set.code, set.err).toBe(0);
    expect(existsSync(savedKeyPath(env, 'zai'))).toBe(true);
    const show = await cli(['settings', 'show', '--json'], env);
    expect(show.code).toBe(0);
    await cli(['settings', '--standard', 'zai:glm-5.4'], env);
    const shown = await cli(['settings', 'show', '--json'], env);
    expect(shown.json().keys.find((k: { account: string }) => k.account === 'zai')).toMatchObject({ found: true, source: { from: 'saved' } });
    const inline = await cli(['settings', 'key', 'set', 'zai', key], env);
    expect(inline.code).toBe(1);
    const rm = await cli(['settings', 'key', 'rm', 'zai', '--json'], env);
    expect(rm.code).toBe(0);
    expect(existsSync(savedKeyPath(env, 'zai'))).toBe(false);
    const everything = [set, show, shown, inline, rm].map((r) => r.out + r.err).join('') + readFileSync(localConfigPath(env), 'utf8');
    expect(everything).not.toContain(key);
  });

  it("models lists an account's models", async () => {
    const env = tenv();
    writeLocalConfig(env, STARTER);
    const r = await cli(['settings', 'models', 'gateway', '--json'], env);
    expect(r.code, r.err).toBe(0);
    expect(r.json().accounts[0].models.map((m: { id: string }) => m.id)).toContain('anthropic/claude-sonnet-5.5');
  });
});

describe('the hidden key prompt', () => {
  it('stays on one line at a wide terminal however long the key gets', async () => {
    let drawn = '';
    const long = 'k'.repeat(300);
    const key = await askKey({ write: (s) => void (drawn += s), env: { NO_COLOR: '1' }, keys: scriptedKeys([...long, 'return']), columns: 120 }, 'Paste the Z.ai GLM Coding Plan key');
    expect(key).toBe(long);
    const frames = drawn.split('\r').map((f) => f.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));
    expect(Math.max(...frames.map((f) => [...f].length))).toBeLessThan(120);
    expect(drawn).not.toContain(long.slice(0, 10));
  });
});

describe('what an account still needs', () => {
  const stillNeeds = (env: Env, config: LocalConfig) => Object.fromEntries(readAccounts(env, config).map((account) => [account.name, accountStillNeeds(account)]));

  it('a key for an account without one, and sign-in for a ChatGPT plan nobody signed in to', () => {
    const env = tenv({ ZAI_API_KEY: 'planted-zai-env-placeholder', PHANTOM_KEYCHAIN: '0' });
    writeLocalConfig(env, PLANS);
    expect(stillNeeds(env, PLANS)).toEqual({ zai: null, gateway: 'needs a key', chatgpt: 'needs sign-in' });
    writeSecret(env, savedKeyPath(env, 'gateway'), 'planted-gateway-saved-placeholder');
    expect(stillNeeds(env, PLANS)).toEqual({ zai: null, gateway: null, chatgpt: 'needs sign-in' });
  });

  it('plan use allowed for a ChatGPT sign-in without plan use, and nothing once it has it', () => {
    const env = tenv({ ZAI_API_KEY: 'planted-zai-env-placeholder', PHANTOM_KEYCHAIN: '0' });
    writeLocalConfig(env, PLANS);
    writeSecret(env, savedKeyPath(env, 'gateway'), 'planted-gateway-saved-placeholder');
    const signedIn = (scopes: string[]): Credentials => ({
      email: 'person@example.com',
      issuer: 'https://auth.openai.com',
      subject: 'user-1',
      client_id: 'client-1',
      ext_agent_host_id: 'urn:uuid:host',
      id_token: 'id',
      access_token: 'access-token-never-shown',
      refresh_token: 'refresh-token-never-shown',
      token_type: 'Bearer',
      expires_in: 3600,
      scopes,
      saved_at: new Date().toISOString(),
    });
    saveCredentials(env, signedIn(['openid']));
    expect(stillNeeds(env, PLANS)).toEqual({ zai: null, gateway: null, chatgpt: 'needs plan use allowed' });
    saveCredentials(env, signedIn([PLAN_SCOPE]));
    expect(stillNeeds(env, PLANS)).toEqual({ zai: null, gateway: null, chatgpt: null });
  });

  it('nothing when every account is ready', () => {
    const env = tenv({ AI_GATEWAY_API_KEY: 'planted-gateway-env-placeholder' });
    expect(stillNeeds(env, STARTER)).toEqual({ gateway: null });
  });
});
