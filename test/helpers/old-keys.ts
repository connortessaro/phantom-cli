import { writeSecret } from '../../src/core/secrets.mts';
import { keyPath, savePhantomKey } from '../../src/agents/phantom-key.mts';
import type { Env } from './env.ts';

/** A key saved the way phantom login once saved it, before it wrote which site issued the key. */
export function saveOldKey(env: Env, key: string): string {
  writeSecret(env, keyPath(env), key + '\n');
  return keyPath(env);
}

export function saveMadeKey(env: Env, key: string): void {
  savePhantomKey(env, key, env.PHANTOM_BASE_URL);
}
