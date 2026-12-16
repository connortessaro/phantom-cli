import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { phantomKeyNotice, readNamedKey, resolveApiKey, startModel } from '../../src/agents/phantom-key.mts';
import { cleanDirs, tenv } from '../helpers/env.ts';
import { saveLoginKey, saveOldKey, saveOldNamedKey } from '../helpers/old-keys.ts';

afterEach(cleanDirs);

describe('agents/phantom-key', () => {
  it('reads PHANTOM_KEY_NAME first, then PHANTOM_API_KEY, then the saved key, else nothing, and says when an environment key wins over the saved one', () => {
    const env = tenv();
    expect(resolveApiKey(env)).toBeNull();
    saveLoginKey(env, 'sk-phantom-default');
    expect(resolveApiKey(env)).toEqual({ key: 'sk-phantom-default', from: 'phantom login' });
    expect(phantomKeyNotice(env, resolveApiKey(env))).toBeNull();
    const withEnvKey = { ...env, PHANTOM_API_KEY: 'sk-phantom-env' };
    expect(resolveApiKey(withEnvKey)).toEqual({ key: 'sk-phantom-env', from: 'PHANTOM_API_KEY' });
    expect(phantomKeyNotice(withEnvKey, resolveApiKey(withEnvKey))).toBe('phantom uses the key in PHANTOM_API_KEY, not the one phantom login saved.');
    saveOldNamedKey(env, 'work', 'sk-phantom-work');
    expect(resolveApiKey({ ...withEnvKey, PHANTOM_KEY_NAME: 'work' })).toEqual({ key: 'sk-phantom-work', from: 'PHANTOM_KEY_NAME' });
  });

  it('sends the saved key only to the site that issued it, while a key the user passes goes wherever PHANTOM_BASE_URL points', () => {
    const env = tenv({ PHANTOM_BASE_URL: 'https://phantom.codes/v1' });
    saveLoginKey(env, 'sk-phantom-production');
    const elsewhere = { ...env, PHANTOM_BASE_URL: 'https://preview.example.test/v1' };
    expect(() => resolveApiKey(elsewhere)).toThrow(
      'The key phantom login saved was issued by https://phantom.codes, and PHANTOM_BASE_URL points at https://preview.example.test, so phantom won\'t send it there. Run phantom logout, then phantom login, to sign in to https://preview.example.test, or pass a key for it in PHANTOM_API_KEY.',
    );
    expect(resolveApiKey({ ...elsewhere, PHANTOM_API_KEY: 'sk-phantom-preview' })).toEqual({ key: 'sk-phantom-preview', from: 'PHANTOM_API_KEY' });
    const older = tenv({ PHANTOM_BASE_URL: 'https://preview.example.test/v1' });
    saveOldKey(older, 'sk-phantom-no-origin-file');
    expect(() => resolveApiKey(older)).toThrow(/issued by https:\/\/phantom\.codes/);
  });

  it('refuses a name that is not a saved key, or not a valid name, without guessing', () => {
    const env = tenv();
    expect(() => readNamedKey(env, 'missing')).toThrow(/No saved key named missing/);
    expect(() => readNamedKey(env, '../escape')).toThrow(/Key names use letters/);
  });

  it('starts agents on the model an older phantom picked, or phantom', () => {
    const env = tenv();
    expect(startModel(env)).toBe('phantom');
    writeFileSync(path.join(env.PHANTOM_STATE_DIR!, 'model'), 'phantom:private\n');
    expect(startModel(env)).toBe('phantom:private');
    writeFileSync(path.join(env.PHANTOM_STATE_DIR!, 'model'), '\n');
    expect(startModel(env)).toBe('phantom');
  });
});
