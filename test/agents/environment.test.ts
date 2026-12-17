import { describe, it, expect, afterEach } from 'vitest';
import { AGENTS } from '../../src/agents/command.mts';
import { cleanDirs, tmp } from '../helpers/env.ts';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const saveModel = (env: { PHANTOM_STATE_DIR: string }, id: string) => writeFileSync(path.join(env.PHANTOM_STATE_DIR, 'model'), `${id}\n`);

const SECRET = 'sk-phantom-the-real-key';
const shell = {
  PATH: '/usr/bin',
  HOME: '/home/someone',
  PHANTOM_API_KEY: SECRET,
  PHANTOM_KEY_NAME: 'work',
  PHANTOM_AGENT_TOKEN: 'stale-token-from-an-outer-run',
  ANTHROPIC_AUTH_TOKEN: 'other',
};

afterEach(cleanDirs);

describe.each(['claude', 'codex', 'pi', 'opencode'] as const)('phantom %s child environment', (name) => {
  const launched = () => AGENTS[name].launch('http://127.0.0.1:1', [], shell, tmp(), 'run-token');

  it('drops the real key and the saved key name', () => {
    const { env } = launched();
    expect(env.PHANTOM_API_KEY).toBeUndefined();
    expect(env.PHANTOM_KEY_NAME).toBeUndefined();
  });

  it('holds the real key nowhere, in any variable or argument', () => {
    const { env, args } = launched();
    expect(JSON.stringify(env)).not.toContain(SECRET);
    expect(JSON.stringify(args)).not.toContain(SECRET);
  });

  it('gives the agent this run\'s token, not a stale one', () => {
    expect(launched().env.PHANTOM_AGENT_TOKEN).toBe('run-token');
  });

  it("drops the variables local.json reads account keys from, so the agent can't read an account's key", () => {
    const state = tmp();
    writeFileSync(
      path.join(state, 'local.json'),
      JSON.stringify({
        accounts: { zai: { kind: 'zai-coding-plan', key: { from: 'env', name: 'ZAI_API_KEY' } }, chatgpt: { kind: 'chatgpt-plan' } },
        tiers: { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' } },
      }),
    );
    const { env } = AGENTS[name].launch('http://127.0.0.1:1', [], { ...shell, PHANTOM_STATE_DIR: state, ZAI_API_KEY: 'planted-zai-key' }, tmp(), 'run-token');
    expect(env.ZAI_API_KEY).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain('planted-zai-key');
    expect(env.PATH).toBe('/usr/bin');
  });

  it("drops every name in the catalog's keyEnv list for each account's provider, even when the account reads its key elsewhere", () => {
    const state = tmp();
    writeFileSync(
      path.join(state, 'local.json'),
      JSON.stringify({
        accounts: { gateway: { kind: 'gateway', key: { from: 'saved' } }, zai: { kind: 'zai-coding-plan', key: { from: 'env', name: 'ZAI_API_KEY' } } },
        tiers: { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'gateway', model: 'anthropic/claude-sonnet-5.5' } },
      }),
    );
    const planted = { AI_GATEWAY_API_KEY: 'planted-gateway-key', ZAI_API_KEY: 'planted-zai-key', ZHIPU_API_KEY: 'planted-zhipu-key' };
    const { env } = AGENTS[name].launch('http://127.0.0.1:1', [], { ...shell, PHANTOM_STATE_DIR: state, ...planted }, tmp(), 'run-token');
    for (const [variable, value] of Object.entries(planted)) {
      expect(env[variable]).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain(value);
    }
    expect(env.PATH).toBe('/usr/bin');
  });

  it.each(['phantom-server', 'this-computer'] as const)('drops a Phantom key under any variable name when routing on %s', (routesOn) => {
    const planted = { PHANTOM_ADMIN_API_KEY: 'sk-phantom-planted-admin-key', SOME_TOOL_AUTH: 'Bearer sk-phantom-planted-bearer-key' };
    const { env } = AGENTS[name].launch('http://127.0.0.1:1', [], { ...shell, PHANTOM_STATE_DIR: tmp(), ...planted }, tmp(), 'run-token', routesOn);
    expect(env.PHANTOM_ADMIN_API_KEY).toBeUndefined();
    expect(env.SOME_TOOL_AUTH).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain('sk-phantom-');
    expect(env.PATH).toBe('/usr/bin');
  });

  it("drops ZAI_API_KEY, Z.ai's own name for its key, for a Z.ai account that reads its key from the Keychain", () => {
    const state = tmp();
    writeFileSync(
      path.join(state, 'local.json'),
      JSON.stringify({
        accounts: { zai: { kind: 'zai-coding-plan', key: { from: 'saved' } } },
        tiers: { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'zai', model: 'glm-5.4' } },
      }),
    );
    const { env } = AGENTS[name].launch('http://127.0.0.1:1', [], { ...shell, PHANTOM_STATE_DIR: state, ZAI_API_KEY: 'planted-zai-key' }, tmp(), 'run-token', 'this-computer');
    expect(env.ZAI_API_KEY).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain('planted-zai-key');
  });

  it("won't start the agent at all when local.json can't be read, since it can't tell which variables hold keys", () => {
    const state = tmp();
    for (const text of ['{"accounts": {"deepseek": {"kind": "deepseek", "key": {"from": "env", "name": "MY_DEEPSEEK"}},}}', JSON.stringify({ accounts: { zai: { kind: 'zai-coding-plan' } }, tiers: { standard: { account: 'not-listed', model: 'glm-5.4' } } })]) {
      writeFileSync(path.join(state, 'local.json'), text);
      expect(() => AGENTS[name].launch('http://127.0.0.1:1', [], { ...shell, PHANTOM_STATE_DIR: state, MY_DEEPSEEK: 'planted-deepseek-key' }, tmp(), 'run-token')).toThrow(/local\.json(:| is not valid JSON\. Move it aside, then run phantom settings\.)/);
    }
  });

  it('keeps the rest of the environment, so the agent still runs', () => {
    const { env } = launched();
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/home/someone');
  });
});

describe('phantom claude background model', () => {
  const settingsEnv = (env: Record<string, string | undefined>) => JSON.parse(AGENTS.claude.launch('http://127.0.0.1:1', [], env, tmp(), 'run-token').args[1]).env;

  it('follows the model chosen with phantom models, so zero data retention covers background calls', () => {
    const env = { PHANTOM_STATE_DIR: tmp() };
    saveModel(env, 'phantom:private');
    expect(settingsEnv(env).ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-code/phantom:private');
  });

  it('is phantom until a model is chosen', () => {
    expect(settingsEnv({ PHANTOM_STATE_DIR: tmp() }).ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-code/phantom');
  });

  it('leaves a background model the user set in their shell alone', () => {
    expect(settingsEnv({ PHANTOM_STATE_DIR: tmp(), ANTHROPIC_DEFAULT_HAIKU_MODEL: 'mine' }).ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
  });
});
