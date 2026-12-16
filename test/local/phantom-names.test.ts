import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { cleanDirs, cli, tenv, type Env } from '../helpers/env.ts';
import { BASE, json, stubFetch } from '../helpers/fetch.ts';
import { localConfigPath, writeLocalConfig } from '../../src/local/config.mts';
import { STARTER } from '../helpers/fixtures.ts';

const realFetch = globalThis.fetch;

const PHANTOM_MODELS = [
  { id: 'phantom', name: 'Phantom', kind: 'chat', capabilities: ['vision'] },
  { id: 'phantom:free', name: 'Phantom Free', kind: 'chat', free: true, capabilities: [] },
  { id: 'phantom:private', name: 'Phantom Private', kind: 'chat', zdr: true, no_training: true, capabilities: [] },
  { id: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku 5.5', kind: 'chat', zdr: true, capabilities: ['vision'] },
  { id: 'openai/text-embedding-3-small', kind: 'embedding', zdr: true, capabilities: [] },
];

beforeEach(() => {
  stubFetch((url) => (url === `${BASE}/models` ? json({ data: PHANTOM_MODELS }) : json({ error: { code: 'not_stubbed' } }, 404)));
});

afterEach(() => {
  globalThis.fetch = realFetch;
  cleanDirs();
});

const saved = (env: Env) => JSON.parse(readFileSync(localConfigPath(env), 'utf8'));

describe('phantom settings, with the Phantom AI names', () => {
  it('--standard phantom --frontier phantom:zdr saves the routers phantom and phantom:private, and says them by their short names', async () => {
    const env = tenv();
    const r = await cli(['settings', '--standard', 'phantom', '--frontier', 'phantom:zdr', '--table'], env);
    expect(r.code).toBe(0);
    expect(saved(env).tiers).toEqual({ standard: { account: 'phantom', model: 'phantom' }, frontier: { account: 'phantom', model: 'phantom:private' } });
    expect(saved(env).accounts).toEqual({ phantom: { kind: 'phantom' } });
    expect(r.out).toContain('Standard: phantom on phantom');
    expect(r.out).toContain('Frontier: phantom:zdr on phantom');
  });

  it('phantom:free, the full phantom:phantom:private and a vendor/model id all work, and another Phantom AI account takes the same names', async () => {
    const env = tenv();
    writeLocalConfig(env, { ...STARTER, accounts: { ...STARTER.accounts, work: { provider: 'phantom', signIn: { plan: 'phantom' } } } });
    const names = await cli(['settings', '--standard', 'phantom:free', '--frontier', 'work:zdr', '--json'], env);
    expect(names.code).toBe(0);
    expect(saved(env).tiers).toEqual({ standard: { account: 'phantom', model: 'phantom:free' }, frontier: { account: 'work', model: 'phantom:private' } });
    const ids = await cli(['settings', '--standard', 'phantom:phantom:private', '--frontier', 'phantom:anthropic/claude-haiku-5.5', '--json'], env);
    expect(ids.code).toBe(0);
    expect(saved(env).tiers).toEqual({ standard: { account: 'phantom', model: 'phantom:private' }, frontier: { account: 'phantom', model: 'anthropic/claude-haiku-5.5' } });
  });

  it('still asks for an account and a model when the bare name is not a Phantom AI account', async () => {
    const env = tenv();
    const r = await cli(['settings', '--standard', 'zai', '--frontier', 'phantom', '--json'], env);
    expect(r.code).toBe(1);
    expect(r.error()).toMatchObject({ code: 'local_setup_usage', message: expect.stringContaining('--standard needs an account and a model') });
    expect((await cli(['settings', '--standard', 'phantom:', '--frontier', 'phantom', '--json'], env)).error().code).toBe('local_setup_usage');
  });

  it('refuses a name it does not know, including the retired phantom:zdr, and leaves local.json alone', async () => {
    const env = tenv();
    for (const wrong of ['phantom:nope', 'phantom:private', 'phantom:phantom:zdr']) {
      const r = await cli(['settings', '--standard', wrong, '--frontier', 'phantom', '--json'], env);
      expect(r.code).toBe(1);
      expect(r.error()).toMatchObject({ code: 'local_setup_usage', message: expect.stringContaining('use phantom, phantom:free, phantom:zdr or a vendor/model id') });
    }
    expect(() => readFileSync(localConfigPath(env))).toThrow();
  });

  it('settings models phantom lists which models are ZDR and which are free, in JSON and in the table', async () => {
    const env = tenv();
    const r = await cli(['settings', 'models', 'phantom', '--json'], env);
    expect(r.json().accounts[0].models).toEqual([
      { id: 'phantom', name: 'Phantom', images: true },
      { id: 'phantom:free', name: 'Phantom Free', images: false, free: true },
      { id: 'phantom:private', name: 'Phantom Private', images: false, zdr: true },
      { id: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku 5.5', images: true, zdr: true },
    ]);
    const table = await cli(['settings', 'models', 'phantom', '--table'], env);
    expect(table.out).toMatch(/phantom:free +Phantom Free {2}free\n/);
    expect(table.out).toMatch(/anthropic\/claude-haiku-5\.5 +Claude Haiku 5\.5 {2}ZDR\n/);
  });
});
