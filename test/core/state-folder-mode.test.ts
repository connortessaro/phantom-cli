import { afterEach, describe, it, expect } from 'vitest';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { writeSecret } from '../../src/core/secrets.mts';
import { saveOldKey as saveApiKey, saveOldNamedKey as saveNamedKey } from '../helpers/old-keys.ts';
import { cleanDirs, tmp } from '../helpers/env.ts';

afterEach(cleanDirs);

const mode = (folder: string) => statSync(folder).mode & 0o777;

function oldInstall() {
  const parent = tmp('phantom-old-install-');
  const state = path.join(parent, 'phantom-key');
  mkdirSync(state, { recursive: true });
  chmodSync(parent, 0o755);
  chmodSync(state, 0o755);
  return { parent, state, env: { PHANTOM_STATE_DIR: state, PHANTOM_KEYCHAIN: '0' } };
}

describe('the state folder a secret is written into', () => {
  it('goes from 755 to 700 when the CLI saves a key', () => {
    const { state, env } = oldInstall();
    saveApiKey(env, 'sk-phantom-abc');
    expect(mode(state)).toBe(0o700);
  });

  it('takes the keys folder down with it when a named key is saved', () => {
    const { state, env } = oldInstall();
    mkdirSync(path.join(state, 'keys'));
    chmodSync(path.join(state, 'keys'), 0o755);
    saveNamedKey(env, 'coding', 'sk-phantom-abc');
    expect(mode(state)).toBe(0o700);
    expect(mode(path.join(state, 'keys'))).toBe(0o700);
  });

  it('never changes the folder above it', () => {
    const { parent, state, env } = oldInstall();
    saveApiKey(env, 'sk-phantom-abc');
    expect(mode(state)).toBe(0o700);
    expect(mode(parent)).toBe(0o755);
  });

  it('leaves a folder outside the state folder alone', () => {
    const { env } = oldInstall();
    const elsewhere = tmp('phantom-elsewhere-');
    chmodSync(elsewhere, 0o755);
    writeSecret(env, path.join(elsewhere, 'secret'), 'value');
    expect(mode(elsewhere)).toBe(0o755);
  });

  it('is made 700 when it does not exist yet', () => {
    const state = path.join(tmp('phantom-fresh-'), 'state', 'deeper');
    saveApiKey({ PHANTOM_STATE_DIR: state, PHANTOM_KEYCHAIN: '0' }, 'sk-phantom-abc');
    expect(mode(state)).toBe(0o700);
  });
});
