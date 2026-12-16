// docs: A local.json, a saved `model` file or a `--standard`/`--frontier` flag written before the rename, naming `phantom-1`, `phantom-1:free` or `phantom-1:private` (bare or after `phantom:`): read as the new ids, saved back as the new ids on the next write, and sent as the new ids
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cleanDirs, cli, tenv, type Env } from '../helpers/env.ts';
import { BASE, json, stubFetch } from '../helpers/fetch.ts';
import { localConfigPath, parseLocalConfig, readLocalConfig, writeLocalConfig } from '../../src/local/config.mts';
import { stateDir } from '../../src/core/state.mts';
import { startModel } from '../../src/agents/phantom-key.mts';
import { phantomModelAfterAccount, phantomRouterIdIn } from '../../src/local/accounts.mts';

const realFetch = globalThis.fetch;

const PHANTOM_MODELS = [
  { id: 'phantom', name: 'Phantom', kind: 'chat', capabilities: ['vision'] },
  { id: 'phantom:free', name: 'Phantom Free', kind: 'chat', free: true, capabilities: [] },
  { id: 'phantom:private', name: 'Phantom Private', kind: 'chat', zdr: true, no_training: true, capabilities: [] },
];

beforeEach(() => {
  stubFetch((url) => (url === `${BASE}/models` ? json({ data: PHANTOM_MODELS }) : json({ error: { code: 'not_stubbed' } }, 404)));
});

afterEach(() => {
  globalThis.fetch = realFetch;
  cleanDirs();
});

const savedFile = (env: Env) => JSON.parse(readFileSync(localConfigPath(env), 'utf8'));

function savedWithModel(env: Env, standard: string, frontier: string) {
  mkdirSync(stateDir(env), { recursive: true });
  const file = { log: true, sensitivity: 'balanced', improveAiModel: false, accounts: { phantom: { kind: 'phantom' } }, tiers: { standard: { account: 'phantom', model: standard }, frontier: { account: 'phantom', model: frontier } } };
  writeFileSync(localConfigPath(env), JSON.stringify(file, null, 2) + '\n', { mode: 0o600 });
}

describe('a local.json an older phantom wrote', () => {
  it('reads the ids from before the rename as the new ones', () => {
    const env = tenv();
    savedWithModel(env, 'phantom-1', 'phantom-1:free');
    expect(readLocalConfig(env).tiers).toEqual({ standard: { account: 'phantom', model: 'phantom' }, frontier: { account: 'phantom', model: 'phantom:free' } });

    savedWithModel(env, 'phantom-1:private', 'phantom:phantom-1:free');
    expect(readLocalConfig(env).tiers).toEqual({ standard: { account: 'phantom', model: 'phantom:private' }, frontier: { account: 'phantom', model: 'phantom:free' } });
  });

  it('reads each spelling a tier may hold, and leaves a vendor model id alone', () => {
    for (const [saved, id] of [
      ['phantom', 'phantom'],
      ['phantom:free', 'phantom:free'],
      ['phantom:private', 'phantom:private'],
      ['phantom:zdr', 'phantom:private'],
      ['phantom-1', 'phantom'],
      ['phantom-1:free', 'phantom:free'],
      ['phantom-1:private', 'phantom:private'],
      ['phantom:phantom-1', 'phantom'],
      ['phantom:phantom-1:free', 'phantom:free'],
      ['phantom:phantom-1:private', 'phantom:private'],
    ] as const) {
      expect(phantomRouterIdIn(saved)).toBe(id);
    }
    expect(phantomRouterIdIn('anthropic/claude-haiku-5.5')).toBeUndefined();
    expect(phantomRouterIdIn('phantom-1:zdr')).toBeUndefined();
  });

  it('keeps the old ids valid in a tier flag, which saves the new ones', () => {
    const env = tenv();
    savedWithModel(env, 'phantom-1', 'phantom-1:free');
    const settings = readLocalConfig(env);
    writeLocalConfig(env, settings);
    expect(savedFile(env).tiers).toEqual({ standard: { account: 'phantom', model: 'phantom' }, frontier: { account: 'phantom', model: 'phantom:free' } });
  });

  it('writes the new ids over the old ones when a command saves', async () => {
    const env = tenv();
    savedWithModel(env, 'phantom-1:private', 'phantom-1:free');
    const r = await cli(['settings', '--sensitivity', 'strict', '--json'], env);
    expect(r.code).toBe(0);
    expect(savedFile(env).tiers).toEqual({ standard: { account: 'phantom', model: 'phantom:private' }, frontier: { account: 'phantom', model: 'phantom:free' } });
  });
});

describe('a target typed with the old ids', () => {
  it('resolves the short names and the old ids after the account', () => {
    expect(phantomModelAfterAccount('')).toBe('phantom');
    expect(phantomModelAfterAccount('free')).toBe('phantom:free');
    expect(phantomModelAfterAccount('zdr')).toBe('phantom:private');
    expect(phantomModelAfterAccount('phantom-1')).toBe('phantom');
    expect(phantomModelAfterAccount('phantom-1:free')).toBe('phantom:free');
    expect(phantomModelAfterAccount('phantom-1:private')).toBe('phantom:private');
  });

  it('saves a flag typed the old way as the new ids', async () => {
    const env = tenv();
    const r = await cli(['settings', '--standard', 'phantom:phantom-1:free', '--frontier', 'phantom:phantom-1:private', '--json'], env);
    expect(r.code).toBe(0);
    expect(savedFile(env).tiers).toEqual({ standard: { account: 'phantom', model: 'phantom:free' }, frontier: { account: 'phantom', model: 'phantom:private' } });
  });

  it('still tells a person what a tier is set to by its short name', async () => {
    const env = tenv();
    const r = await cli(['settings', '--standard', 'phantom:phantom-1:private', '--frontier', 'phantom:phantom-1:free', '--table'], env);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Standard: phantom:zdr on phantom');
    expect(r.out).toContain('Frontier: phantom:free on phantom');
  });
});

describe('the saved model file', () => {
  it('names the new id when an older phantom saved phantom-1 there', () => {
    const env = tenv();
    mkdirSync(stateDir(env), { recursive: true });
    writeFileSync(path.join(stateDir(env), 'model'), 'phantom-1\n');
    expect(startModel(env)).toBe('phantom');
    writeFileSync(path.join(stateDir(env), 'model'), 'deepseek/deepseek-v4.1-flash-1017\n');
    expect(startModel(env)).toBe('deepseek/deepseek-v4.1-flash-1017');
  });

  it('names phantom with no file at all', () => {
    expect(startModel(tenv())).toBe('phantom');
  });
});

describe('parsing a local.json', () => {
  it('accepts the old ids in both tiers, and refuses the retired phantom-1:zdr', () => {
    const file = { accounts: { phantom: { kind: 'phantom' } }, tiers: { standard: { account: 'phantom', model: 'phantom-1' }, frontier: { account: 'phantom', model: 'phantom-1:free' } } };
    expect(parseLocalConfig(JSON.stringify(file)).tiers.standard.model).toBe('phantom');
    const retired = { ...file, tiers: { ...file.tiers, standard: { account: 'phantom', model: 'phantom-1:zdr' } } };
    expect(() => parseLocalConfig(JSON.stringify(retired))).toThrow(/use phantom, phantom:free, phantom:zdr or a vendor\/model id/);
  });
});
