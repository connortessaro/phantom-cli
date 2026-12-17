import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { CliError } from '../core/errors.mts';
import { answerError, apiBase, DEFAULT_BASE_URL, fetchAnswer } from '../core/request.mts';
import { stateDir, writePrivate, type Env } from '../core/state.mts';
import { readSecret, removeSecret, writeSecret } from '../core/secrets.mts';

export const PHANTOM_KEY_PREFIX = 'sk-phantom-';

export const CLI_KEYS_PATH = '/cli-keys';

const MAKE_KEY_TIMEOUT_MS = 5_000;

export function keyPath(env: Env): string {
  return path.join(stateDir(env), 'key');
}

const siteOf = (baseUrl: string | undefined) => new URL(apiBase(baseUrl)).origin;

function keyOnDisk(env: Env): string | null {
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

/** The Phantom key saved for the site PHANTOM_BASE_URL names, or null. A key goes only to the site that made it. */
export function savedPhantomKey(env: Env, baseUrl = env.PHANTOM_BASE_URL): string | null {
  const key = keyOnDisk(env);
  return key?.startsWith(PHANTOM_KEY_PREFIX) && keyOrigin(env, key) === siteOf(baseUrl) ? key : null;
}

/**
 * This computer's Phantom key, which asks Phantom for each tier and shares Improve AI model traces: the saved one,
 * else one Phantom makes now with no account (POST /v1/cli-keys), saved for next time.
 */
export async function phantomKey(env: Env, baseUrl = env.PHANTOM_BASE_URL): Promise<string> {
  const saved = savedPhantomKey(env, baseUrl);
  if (saved) return saved;
  const { res, answer } = await fetchAnswer(`${apiBase(baseUrl)}${CLI_KEYS_PATH}`, { method: 'POST' }, `POST ${CLI_KEYS_PATH}`, MAKE_KEY_TIMEOUT_MS);
  if (!res.ok) throw answerError(res.status, answer);
  const key = (answer.json as { api_key?: unknown } | null)?.api_key;
  if (typeof key !== 'string' || !key.startsWith(PHANTOM_KEY_PREFIX)) throw new CliError('Phantom answered without a key.', 'cli_key_answer_invalid');
  savePhantomKey(env, key, baseUrl);
  return key;
}

/** Saves `key` as this computer's Phantom key for the site PHANTOM_BASE_URL names, in place of any other. */
export function savePhantomKey(env: Env, key: string, baseUrl = env.PHANTOM_BASE_URL): void {
  forgetPhantomKey(env);
  writePrivate(env, keyOriginPath(env, key), siteOf(baseUrl) + '\n');
  writeSecret(env, keyPath(env), key);
}

/** This computer's Phantom key: `get` makes one when none is saved, and `refused` forgets one Phantom no longer takes. */
export type PhantomKeySource = { get: () => Promise<string>; refused: () => void };

export const phantomKeySource = (env: Env): PhantomKeySource => ({ get: () => phantomKey(env), refused: () => forgetPhantomKey(env) });

/** Forgets the saved key, so the next {@link phantomKey} makes a new one. */
export function forgetPhantomKey(env: Env): void {
  const key = keyOnDisk(env);
  if (key === null && !existsSync(keyPath(env))) return;
  removeSecret(keyPath(env));
  if (key) rmSync(keyOriginPath(env, key), { force: true });
}
