import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { nodeCheck } from '../../src/cli/doctor.mts';
import { PLAN_SCOPE, saveCredentials, type Credentials } from '../../src/chatgpt/session.mts';
import { localConfigPath, writeLocalConfig, type LocalConfig } from '../../src/local/config.mts';
import { savePhantomSignIn } from '../../src/agents/phantom-key.mts';
import { STARTER } from '../helpers/fixtures.ts';
import { BASE, calls, json, stubFetch } from '../helpers/fetch.ts';
import { cleanDirs, cli, tenv, type Env } from '../helpers/env.ts';

const installed = vi.hoisted(() => ({ bins: new Set(['pi', 'opencode', 'claude', 'codex']) }));

vi.mock('../../src/agents/command.mts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../src/agents/command.mts')>();
  return { ...orig, onPath: (bin: string) => installed.bins.has(bin) };
});

const realFetch = globalThis.fetch;

const GATEWAY_KEY = 'gw-secret-value-that-must-never-print-1234';

type CheckJson = { id: string; state: 'ok' | 'warn' | 'fail'; message: string };

function serverUp() {
  return stubFetch((url) => {
    if (url === `${BASE}/api/health`) return json({ status: 'ok', database: 'connected' });
    if (url === `${BASE}/api/version`) return json({ service: 'phantom', commit: 'abc1234def5678' });
    return json({ error: { code: 'not_found', message: url } }, 404);
  });
}

function healthyEnv(extra: Env = {}): Env {
  const env = tenv({ AI_GATEWAY_API_KEY: GATEWAY_KEY, PHANTOM_API_KEY: 'sk-phantom-doctor-test', ...extra });
  writeLocalConfig(env, STARTER);
  return env;
}

async function doctor(env: Env) {
  const r = await cli(['doctor', '--json'], env);
  const report = r.json() as { ok: boolean; checks: CheckJson[] };
  const state = (id: string) => report.checks.find((c) => c.id === id)?.state;
  return { ...r, report, state };
}

const credentials = (scopes: string[], savedAt = new Date().toISOString()): Credentials => ({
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
  saved_at: savedAt,
});

const withPlanTier = (env: Env): LocalConfig => {
  const config: LocalConfig = { ...STARTER, accounts: { ...STARTER.accounts, chatgpt: { provider: 'openai-chatgpt', signIn: { plan: 'chatgpt' } } }, tiers: { ...STARTER.tiers, frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' } } };
  writeLocalConfig(env, config);
  return config;
};

beforeEach(() => {
  cleanDirs();
  installed.bins = new Set(['pi', 'opencode', 'claude', 'codex']);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  cleanDirs();
});

describe('phantom doctor', () => {
  it('passes every check on a healthy setup, exits 0, and never prints a key', async () => {
    serverUp();
    const r = await doctor(healthyEnv());
    expect(r.code).toBe(0);
    expect(r.report.ok).toBe(true);
    expect(r.report.checks.map((c) => c.id)).toEqual(['runtime', 'state-folder', 'local-json', 'key:gateway', 'agents', 'phantom-key', 'server']);
    expect(r.report.checks.filter((c) => c.state !== 'ok')).toEqual([]);
    expect(r.out + r.err).not.toContain(GATEWAY_KEY);
    expect(r.out + r.err).not.toContain('sk-phantom-doctor-test');
  });

  it('prints one line per check at a terminal, passing or not', async () => {
    serverUp();
    const env = healthyEnv({ AI_GATEWAY_API_KEY: undefined, PHANTOM_API_KEY: undefined });
    const jsonRun = await doctor(env);
    expect(new Set(jsonRun.report.checks.map((c) => c.state))).toEqual(new Set(['ok', 'warn', 'fail']));
    const tableRun = await cli(['doctor', '--table'], env);
    expect(tableRun.code).toBe(1);
    const lines = tableRun.out.trimEnd().split('\n');
    expect(lines.filter((line) => /^  [✓!✗] /.test(line))).toHaveLength(jsonRun.report.checks.length);
    expect(lines.at(-1)).toBe('  1 problem, 1 warning.');
  });

  it('says what a problem means for routing, and puts the command that fixes it on its own line under it', async () => {
    serverUp();
    const env = healthyEnv({ AI_GATEWAY_API_KEY: undefined, PHANTOM_API_KEY: undefined });
    const lines = (await cli(['doctor', '--table'], env)).out.split('\n');
    const gateway = lines.findIndex((line) => line.startsWith('  ✗ Vercel AI Gateway'));
    expect(lines[gateway]).toMatch(/no key: .* · used by Standard and Frontier$/);
    expect(lines[gateway + 1]).toMatch(/^ {4} +phantom settings key set gateway$/);
    const signIn = lines.findIndex((line) => line.startsWith('  ! Sign-in'));
    expect(lines[signIn]).toContain('every step goes to Frontier');
    expect(lines[signIn + 1].trim()).toBe('phantom login');
    expect(lines.find((line) => line.startsWith('  ✓ Agents'))).toContain('pi, OpenCode, Claude Code, Codex');
    const healthy = (await cli(['doctor', '--table'], healthyEnv())).out.trimEnd().split('\n');
    expect(healthy.at(-1)).toBe('  No problems.');
    expect(healthy.filter((line) => line.startsWith('    '))).toEqual([]);
  });

  it('asks the site, not the API path, with no key', async () => {
    const fetched = serverUp();
    await doctor(healthyEnv({ PHANTOM_BASE_URL: `${BASE}/v1` }));
    const sent = calls(fetched);
    expect(sent.map((c) => c.url).sort()).toEqual([`${BASE}/api/health`, `${BASE}/api/version`]);
    expect(sent.every((c) => !('Authorization' in c.headers))).toBe(true);
  });

  it('fails, and exits 1, when a tier account reads its key from a variable that is not set', async () => {
    serverUp();
    const r = await doctor(healthyEnv({ AI_GATEWAY_API_KEY: undefined }));
    expect(r.code).toBe(1);
    expect(r.report.ok).toBe(false);
    expect(r.state('key:gateway')).toBe('fail');
    expect(r.report.checks.find((c) => c.id === 'key:gateway')!.message).toContain('phantom settings key set gateway');
  });

  it('only warns about a missing key for an account no tier uses', async () => {
    serverUp();
    const env = healthyEnv();
    writeLocalConfig(env, { ...STARTER, accounts: { ...STARTER.accounts, zai: { provider: 'zai-coding-plan', signIn: { from: 'env', name: 'ZAI_API_KEY' } } } });
    const r = await doctor(env);
    expect(r.code).toBe(0);
    expect(r.state('key:zai')).toBe('warn');
  });

  it('finds a key saved in phantom without printing it', async () => {
    serverUp();
    const env = healthyEnv();
    writeLocalConfig(env, { ...STARTER, accounts: { gateway: { provider: 'vercel', signIn: { from: 'saved' } } } });
    const saved = path.join(env.PHANTOM_STATE_DIR!, 'local', 'keys');
    mkdirSync(saved, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(saved, 'gateway'), GATEWAY_KEY, { mode: 0o600 });
    const r = await doctor(env);
    expect(r.state('key:gateway')).toBe('ok');
    expect(r.out).not.toContain(GATEWAY_KEY);
  });

  it('fails when a file in the state folder can be read by other users, and names it', async () => {
    serverUp();
    const env = healthyEnv();
    chmodSync(localConfigPath(env), 0o644);
    const r = await doctor(env);
    expect(r.code).toBe(1);
    expect(r.state('state-folder')).toBe('fail');
    expect(r.report.checks.find((c) => c.id === 'state-folder')!.message).toContain('local.json (644)');
  });

  it('counts every loose entry, folders included', async () => {
    serverUp();
    const env = healthyEnv();
    const state = env.PHANTOM_STATE_DIR!;
    for (const name of ['a', 'b', 'c']) writeFileSync(path.join(state, name), '', { mode: 0o644 });
    chmodSync(state, 0o755);
    const r = await doctor(env);
    expect(r.state('state-folder')).toBe('fail');
    expect(r.report.checks.find((c) => c.id === 'state-folder')!.message).toMatch(/4 entries/);
  });

  it('passes the state folder check before phantom has saved anything', async () => {
    serverUp();
    const r = await doctor(tenv({ PHANTOM_API_KEY: 'sk-phantom-doctor-test' }));
    expect(r.state('state-folder')).toBe('ok');
    expect(r.state('local-json')).toBe('warn');
    expect(r.code).toBe(0);
  });

  it('warns that routing is not set up when local.json has accounts but no tiers, and fails nothing', async () => {
    serverUp();
    const env = healthyEnv();
    writeFileSync(localConfigPath(env), JSON.stringify({ accounts: { zai: { kind: 'zai-coding-plan', key: { from: 'env', name: 'ZAI_API_KEY' } } } }), { mode: 0o600 });
    const r = await doctor(env);
    expect(r.code).toBe(0);
    expect(r.state('local-json')).toBe('warn');
    expect(r.report.checks.find((c) => c.id === 'local-json')!.message).toBe(`${localConfigPath(env)} has no tiers yet, so phantom pi, opencode, claude and codex can't route on this computer. Run phantom settings.`);
    expect(r.state('key:zai')).toBeUndefined();
  });

  it("fails on a local.json that doesn't parse, and skips the key checks", async () => {
    serverUp();
    const env = healthyEnv();
    writeFileSync(localConfigPath(env), '{ not json', { mode: 0o600 });
    const r = await doctor(env);
    expect(r.code).toBe(1);
    expect(r.state('local-json')).toBe('fail');
    expect(r.report.checks.find((c) => c.id === 'local-json')!.message).toContain('not valid JSON');
    expect(r.state('key:gateway')).toBeUndefined();
  });

  describe('the ChatGPT sign-in, when an account uses the plan', () => {
    it('is not checked when no account uses the plan', async () => {
      serverUp();
      expect((await doctor(healthyEnv())).state('chatgpt')).toBeUndefined();
    });

    it('fails when a tier uses the plan and nobody signed in', async () => {
      serverUp();
      const env = healthyEnv();
      withPlanTier(env);
      const r = await doctor(env);
      expect(r.code).toBe(1);
      expect(r.state('chatgpt')).toBe('fail');
    });

    it('only warns when no tier uses the plan account', async () => {
      serverUp();
      const env = healthyEnv();
      writeLocalConfig(env, { ...STARTER, accounts: { ...STARTER.accounts, chatgpt: { provider: 'openai-chatgpt', signIn: { plan: 'chatgpt' } } } });
      expect((await doctor(env)).state('chatgpt')).toBe('warn');
    });

    it('fails when the sign-in has no plan use', async () => {
      serverUp();
      const env = healthyEnv();
      withPlanTier(env);
      saveCredentials(env, credentials(['openid']));
      expect((await doctor(env)).state('chatgpt')).toBe('fail');
    });

    it('passes when signed in with plan use, and when the token only needs renewing', async () => {
      serverUp();
      const env = healthyEnv();
      withPlanTier(env);
      saveCredentials(env, credentials([PLAN_SCOPE]));
      expect((await doctor(env)).state('chatgpt')).toBe('ok');
      saveCredentials(env, credentials([PLAN_SCOPE], '2020-01-01T00:00:00.000Z'));
      const r = await doctor(env);
      expect(r.state('chatgpt')).toBe('ok');
      expect(r.out).not.toContain('token-never-shown');
    });

    it("fails when the saved sign-in can't be read", async () => {
      serverUp();
      const env = healthyEnv();
      withPlanTier(env);
      mkdirSync(path.join(env.PHANTOM_STATE_DIR!, 'chatgpt'), { recursive: true, mode: 0o700 });
      writeFileSync(path.join(env.PHANTOM_STATE_DIR!, 'chatgpt', 'credentials.json'), '{ broken', { mode: 0o600 });
      expect((await doctor(env)).state('chatgpt')).toBe('fail');
    });
  });

  it('lists the agents found, and warns when none is installed', async () => {
    serverUp();
    const env = healthyEnv();
    installed.bins = new Set(['pi']);
    expect((await doctor(env)).state('agents')).toBe('ok');
    installed.bins = new Set();
    const r = await doctor(env);
    expect(r.state('agents')).toBe('warn');
    expect(r.code).toBe(0);
  });

  it('warns when there is no Phantom key', async () => {
    serverUp();
    const r = await doctor(healthyEnv({ PHANTOM_API_KEY: undefined }));
    expect(r.state('phantom-key')).toBe('warn');
    expect(r.code).toBe(0);
  });

  it('only warns when offline, and still prints every other check', async () => {
    stubFetch(() => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    });
    const r = await doctor(healthyEnv());
    expect(r.code).toBe(0);
    expect(r.state('server')).toBe('warn');
    expect(r.state('key:gateway')).toBe('ok');
  });

  it('fails a tier on Phantom AI without phantom login, and says PHANTOM_API_KEY does not sign it in', async () => {
    serverUp();
    const env = healthyEnv({ PHANTOM_KEYCHAIN: '0' });
    writeLocalConfig(env, { ...STARTER, accounts: { ...STARTER.accounts, phantom: { provider: 'phantom', signIn: { plan: 'phantom' } } }, tiers: { ...STARTER.tiers, standard: { account: 'phantom', model: 'phantom:free' } } });
    const r = await doctor(env);
    expect(r.code).toBe(1);
    expect(r.state('phantom-ai')).toBe('fail');
    expect(r.report.checks.find((c) => c.id === 'phantom-ai')!.message).toContain('PHANTOM_API_KEY picks tiers but does not sign in this account');
    const table = (await cli(['doctor', '--table'], env)).out;
    expect(table).toMatch(/✗ Phantom AI +not signed in: PHANTOM_API_KEY picks tiers but does not sign in this account · used by Standard\n +phantom login\n/);
    expect(table).not.toContain('sk-phantom-doctor-test');
    savePhantomSignIn(env, 'sk-phantom-saved-placeholder', env.PHANTOM_BASE_URL);
    const signedIn = await doctor(env);
    expect(signedIn.state('phantom-ai')).toBe('ok');
    expect(signedIn.code).toBe(0);
  });

  it('only warns when Phantom AI is down', async () => {
    stubFetch((url) => (url.endsWith('/api/health') ? json({ status: 'degraded', error: 'The database did not answer.' }, 503) : json({ commit: null })));
    const r = await doctor(healthyEnv());
    expect(r.code).toBe(0);
    expect(r.state('server')).toBe('warn');
  });

  it('fails on a PHANTOM_BASE_URL phantom refuses to send keys to', async () => {
    const fetched = serverUp();
    const r = await doctor(healthyEnv({ PHANTOM_BASE_URL: 'http://localhost:3000/v1' }));
    expect(r.code).toBe(1);
    expect(r.state('server')).toBe('fail');
    expect(fetched).not.toHaveBeenCalled();
  });

  it('fails cleanly instead of crashing when PHANTOM_STATE_DIR is a regular file', async () => {
    serverUp();
    const env = tenv();
    const fs = await import('node:fs');
    fs.rmSync(env.PHANTOM_STATE_DIR!, { recursive: true, force: true });
    fs.writeFileSync(env.PHANTOM_STATE_DIR!, 'not-a-dir', { mode: 0o600 });
    const r = await doctor(env);
    expect(r.code).toBe(1);
    expect(r.state('state-folder')).toBe('fail');
  });
});

describe('nodeCheck', () => {
  it('passes a Node with the certificate fix and the Bun build', () => {
    expect(nodeCheck({ node: '24.22.1' }).state).toBe('ok');
    expect(nodeCheck({ node: '26.0.0' }).state).toBe('ok');
    expect(nodeCheck({ node: '26.3.0', bun: '1.4.2' }).state).toBe('ok');
  });

  it('warns on a Node 24 that still trusts the compromised certificates', () => {
    expect(nodeCheck({ node: '24.10.0' }).state).toBe('warn');
  });

  it('fails on a Node older than phantom needs', () => {
    expect(nodeCheck({ node: '22.11.0' }).state).toBe('fail');
  });
});
