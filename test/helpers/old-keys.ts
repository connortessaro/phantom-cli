import { writeSecret } from '../../src/core/secrets.mts';
import { keyPath, namedKeyPath, savePhantomSignIn } from '../../src/agents/phantom-key.mts';
import type { Env } from './env.ts';

export function saveOldKey(env: Env, key: string): string {
  writeSecret(env, keyPath(env), key + '\n');
  return keyPath(env);
}

export function saveOldNamedKey(env: Env, name: string, key: string): void {
  writeSecret(env, namedKeyPath(env, name), key + '\n');
}

export function saveLoginKey(env: Env, key: string): void {
  savePhantomSignIn(env, key, env.PHANTOM_BASE_URL);
}
