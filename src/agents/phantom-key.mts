// docs: The Phantom key saved by phantom login, with the site that issued it, and `resolveApiKey`, the key every command that calls Phantom's server uses: PHANTOM_KEY_NAME, then PHANTOM_API_KEY (both typed by the user, so sent wherever PHANTOM_BASE_URL points), then the saved key, which goes only to the site that issued it (another PHANTOM_BASE_URL stops the command). `phantomKeyNotice` is the line a command prints when an environment key wins over the saved one. The Phantom AI provider reads the saved sign-in (`phantomProviderCredential`). A Keychain that can't be read stops the command with its own message, never reads as signed out
import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { die } from '../core/errors.mts';
import { apiBase, DEFAULT_BASE_URL } from '../core/request.mts';
import { stateDir, writePrivate, type Env } from '../core/state.mts';
import { readSecret, removeSecret, writeSecret } from '../core/secrets.mts';
import { phantomRouterNamed } from '../local/accounts.mts';

const KEY_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

export function keyPath(env: Env): string {
  return path.join(stateDir(env), 'key');
}

export function namedKeyPath(env: Env, name: string): string {
  if (!KEY_NAME.test(name)) die(`Key names use letters, numbers, - and _ (up to 32): ${name}`);
  return path.join(stateDir(env), 'keys', name);
}

export function keyId(key: string): string {
  return createHash('sha256').update(key.trim()).digest('hex').slice(0, 12);
}

export type PhantomKey = { key: string; from: 'PHANTOM_KEY_NAME' | 'PHANTOM_API_KEY' | 'phantom login' };

const siteOf = (baseUrl: string | undefined) => new URL(apiBase(baseUrl)).origin;

export function resolveApiKey(env: Env, baseUrl = env.PHANTOM_BASE_URL): PhantomKey | null {
  if (env.PHANTOM_KEY_NAME) return { key: readNamedKey(env, env.PHANTOM_KEY_NAME), from: 'PHANTOM_KEY_NAME' };
  if (env.PHANTOM_API_KEY) return { key: env.PHANTOM_API_KEY, from: 'PHANTOM_API_KEY' };
  const key = savedPhantomKey(env);
  if (!key) return null;
  const issuedBy = keyOrigin(env, key);
  const site = siteOf(baseUrl);
  if (issuedBy !== site) {
    die(`The key phantom login saved was issued by ${issuedBy}, and PHANTOM_BASE_URL points at ${site}, so phantom won't send it there. Run phantom logout, then phantom login, to sign in to ${site}, or pass a key for it in PHANTOM_API_KEY.`, 'key_origin_mismatch');
  }
  return { key, from: 'phantom login' };
}

export function phantomKeyNotice(env: Env, found: PhantomKey | null): string | null {
  if (!found || found.from === 'phantom login' || !existsSync(keyPath(env))) return null;
  return `phantom uses the key in ${found.from}, not the one phantom login saved.`;
}

function savedPhantomKey(env: Env): string | null {
  const file = keyPath(env);
  if (!existsSync(file)) return null;
  return readSecret(env, file).trim() || null;
}

function keyOrigin(env: Env, key: string): string {
  const originFile = keyOriginPath(env, key);
  return existsSync(originFile) ? readFileSync(originFile, 'utf8').trim() : new URL(DEFAULT_BASE_URL).origin;
}

function keyOriginPath(env: Env, key: string): string {
  const fingerprint = createHash('sha256').update(key).digest('hex');
  return path.join(stateDir(env), 'local', 'key-origins', fingerprint);
}

export function phantomProviderCredential(env: Env, baseUrl = env.PHANTOM_BASE_URL): string | null {
  const key = savedPhantomKey(env);
  if (!key?.startsWith('sk-phantom-')) return null;
  return keyOrigin(env, key) === siteOf(baseUrl) ? key : null;
}

export function savePhantomSignIn(env: Env, key: string, baseUrl: string | undefined): void {
  writePrivate(env, keyOriginPath(env, key), siteOf(baseUrl) + '\n');
  writeSecret(env, keyPath(env), key);
}

export function forgetPhantomSignIn(env: Env): boolean {
  const file = keyPath(env);
  if (!existsSync(file)) return false;
  const key = savedPhantomKey(env);
  removeSecret(file);
  if (key) rmSync(keyOriginPath(env, key), { force: true });
  return true;
}

export function readNamedKey(env: Env, name: string): string {
  const file = namedKeyPath(env, name);
  if (!existsSync(file)) die(`No saved key named ${name}. Set PHANTOM_API_KEY instead.`, 'no_key');
  return readSecret(env, file).trim();
}

export function startModel(env: Env): string {
  try {
    const saved = readFileSync(path.join(stateDir(env), 'model'), 'utf-8').trim();
    return (saved && phantomRouterNamed(saved)) || saved || 'phantom';
  } catch {
    return 'phantom';
  }
}
