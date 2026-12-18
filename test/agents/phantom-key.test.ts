import { describe, it, expect, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { keyPath, phantomKey, phantomKeySource, savedPhantomKey } from '../../src/agents/phantom-key.mts';
import { PhantomApiError } from '../../src/core/errors.mts';
import { cleanDirs, tenv } from '../helpers/env.ts';
import { calls, json, phantom } from '../helpers/fetch.ts';
import { saveMadeKey, saveOldKey } from '../helpers/old-keys.ts';

afterEach(cleanDirs);

describe('agents/phantom-key', () => {
  it('has PHANTOM make a key, with no account, the first time, saves it, and uses the saved one after', async () => {
    const env = tenv();
    const fetched = phantom({ 'POST /cli-keys': () => json({ api_key: 'sk-phantom-made' }, 201) });
    expect(savedPhantomKey(env)).toBeNull();
    expect(await phantomKey(env)).toBe('sk-phantom-made');
    expect(await phantomKey(env)).toBe('sk-phantom-made');
    expect(savedPhantomKey(env)).toBe('sk-phantom-made');
    expect(calls(fetched)).toEqual([{ url: 'https://test.local/cli-keys', method: 'POST', headers: {}, body: undefined }]);
  });

  it('sends a saved key only to the site that made it, and makes a new one for another site', async () => {
    const env = tenv({ PHANTOM_BASE_URL: 'https://phantom.codes/v1' });
    saveMadeKey(env, 'sk-phantom-production');
    const elsewhere = { ...env, PHANTOM_BASE_URL: 'https://preview.example.test/v1' };
    expect(savedPhantomKey(elsewhere)).toBeNull();
    phantom({ 'POST /cli-keys': () => json({ api_key: 'sk-phantom-preview' }, 201) }, 'https://preview.example.test/v1');
    expect(await phantomKey(elsewhere)).toBe('sk-phantom-preview');
    expect(savedPhantomKey(env)).toBeNull();
    const older = tenv({ PHANTOM_BASE_URL: 'https://phantom.codes/v1' });
    saveOldKey(older, 'sk-phantom-from-login');
    expect(savedPhantomKey(older)).toBe('sk-phantom-from-login');
    expect(savedPhantomKey({ ...older, PHANTOM_BASE_URL: 'https://preview.example.test/v1' })).toBeNull();
  });

  it('saves nothing when PHANTOM refuses to make a key or answers without one', async () => {
    const env = tenv();
    phantom({ 'POST /cli-keys': () => json({ error: { code: 'rate_limited', message: 'Too many new keys from this address.' } }, 429) });
    await expect(phantomKey(env)).rejects.toSatisfy((err) => err instanceof PhantomApiError && err.status === 429);
    phantom({ 'POST /cli-keys': () => json({ api_key: 'not-a-phantom-key' }, 201) });
    await expect(phantomKey(env)).rejects.toThrow('PHANTOM answered without a key.');
    expect(existsSync(keyPath(env))).toBe(false);
  });

  it('forgets a key PHANTOM refused, so the next one asked for is new', async () => {
    const env = tenv();
    saveMadeKey(env, 'sk-phantom-revoked');
    const source = phantomKeySource(env);
    expect(await source.get()).toBe('sk-phantom-revoked');
    source.refused();
    expect(savedPhantomKey(env)).toBeNull();
    phantom({ 'POST /cli-keys': () => json({ api_key: 'sk-phantom-fresh' }, 201) });
    expect(await source.get()).toBe('sk-phantom-fresh');
  });
});
