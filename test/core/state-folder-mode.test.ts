import { afterEach, describe, it, expect } from 'vitest';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { writeSecret } from '../../src/core/secrets.mts';
import { savedKeyPath } from '../../src/local/keys.mts';
import { saveMadeKey } from '../helpers/old-keys.ts';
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
    saveMadeKey(env, 'sk-phantom-abc');
    expect(mode(state)).toBe(0o700);
  });

  it("takes each folder below it down too when an account's key is saved in local/keys", () => {
    const { state, env } = oldInstall();
    mkdirSync(path.join(state, 'local', 'keys'), { recursive: true });
    chmodSync(path.join(state, 'local'), 0o755);
    chmodSync(path.join(state, 'local', 'keys'), 0o755);
    writeSecret(env, savedKeyPath(env, 'zai'), 'planted-zai-key');
    expect(mode(state)).toBe(0o700);
    expect(mode(path.join(state, 'local'))).toBe(0o700);
    expect(mode(path.join(state, 'local', 'keys'))).toBe(0o700);
  });

  it('never changes the folder above it', () => {
    const { parent, state, env } = oldInstall();
    saveMadeKey(env, 'sk-phantom-abc');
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
    saveMadeKey({ PHANTOM_STATE_DIR: state, PHANTOM_KEYCHAIN: '0' }, 'sk-phantom-abc');
    expect(mode(state)).toBe(0o700);
  });
});
