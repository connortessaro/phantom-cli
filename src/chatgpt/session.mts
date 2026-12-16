// docs: The ChatGPT sign-in saved on this computer: the host id, the credential file, the five states a sign-in can be in, token refresh (one process at a time, under a lock file) and revocation, and the ID token check. A credential file that won't parse or lacks a field stops each command with its path, and logout deletes it
import path from 'node:path';
import { createPublicKey, randomUUID, verify, type JsonWebKey } from 'node:crypto';
import { existsSync, linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { die } from '../core/errors.mts';
import { makePrivateFolder, stateDir, writePrivate, type Env } from '../core/state.mts';

/**
 * Sign in with ChatGPT lets `phantom codex` send `openai/*` models to OpenAI on
 * the user's own ChatGPT plan, from this computer, so the plan pays instead of
 * Phantom credit. The tokens live only in a file here (mode 600) and go only to
 * auth.openai.com and api.openai.com: never to Phantom AI, never into output.
 *
 * The flow follows OpenAI's guide for open-source and locally run apps:
 * https://developers.openai.com/siwc/token-sharing-open-source
 */

/** OpenAI's endpoints, from https://auth.openai.com/.well-known/openid-configuration. */
export const OPENAI = {
  issuer: 'https://auth.openai.com',
  authorize: 'https://auth.openai.com/api/accounts/authorize',
  token: 'https://auth.openai.com/api/accounts/oauth/token',
  revoke: 'https://auth.openai.com/api/accounts/oauth/revoke',
  jwks: 'https://auth.openai.com/.well-known/jwks.json',
  resource: 'https://api.openai.com/v1',
  responses: 'https://api.openai.com/v1/responses',
  usage: 'https://chatgpt.com/settings/usage',
} as const;

export const PLAN_SCOPE = 'chatgpt.tokens.use.direct';

export type Registration = {
  email: string;
  issuer: string;
  subject: string;
  client_id: string;
  ext_agent_host_id: string;
};

export type Credentials = Registration & {
  id_token: string;
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scopes: string[];
  saved_at: string;
};

export type Session =
  | { kind: 'signed-out' }
  | { kind: 'plan-off'; account: Credentials }
  | { kind: 'signed-in'; account: Credentials }
  | { kind: 'expired'; account: Credentials }
  | { kind: 'refresh-failed'; reason: string };

const REFRESH_EARLY = 5 * 60_000;

const REFRESH_TIMEOUT = 30_000;

const LOCK_STALE_AFTER = 2 * REFRESH_TIMEOUT;

const LOCK_WAIT = 10_000;

const LOCK_POLL = 100;

const DEAD_REFRESH = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);

const folder = (env: Env) => path.join(stateDir(env), 'chatgpt');
const credentialsFile = (env: Env) => path.join(folder(env), 'credentials.json');
const hostIdFile = (env: Env) => path.join(folder(env), 'host-id');
const lockFile = (env: Env) => path.join(folder(env), 'refresh.lock');

export function hostId(env: Env): string {
  const file = hostIdFile(env);
  if (existsSync(file)) return readFileSync(file, 'utf-8').trim();
  const id = `urn:uuid:${randomUUID()}`;
  writePrivate(env, file, id + '\n');
  return id;
}

type SavedFile = { saved: Registration | Credentials | null } | { unreadable: string };

function loadSaved(env: Env): SavedFile {
  const file = credentialsFile(env);
  if (!existsSync(file)) return { saved: null };
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf-8'));
  } catch (err) {
    return { unreadable: (err as Error).message };
  }
  const problem = shapeProblem(value);
  return problem ? { unreadable: problem } : { saved: value as Registration | Credentials };
}

function shapeProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'it is not a JSON object';
  const saved = value as Record<string, unknown>;
  const notText = (fields: string[]) => fields.find((field) => typeof saved[field] !== 'string');
  const registration = notText(['subject', 'client_id']);
  if (registration) return `it has no ${registration}`;
  if (!('refresh_token' in saved)) return null;
  const token = notText(['access_token', 'refresh_token', 'saved_at']);
  if (token) return `it has no ${token}`;
  if (typeof saved.expires_in !== 'number') return 'it has no expires_in';
  if (!Array.isArray(saved.scopes) || !saved.scopes.every((scope) => typeof scope === 'string')) return 'it has no scopes';
  return null;
}

export function readSaved(env: Env): Registration | Credentials | null {
  const loaded = loadSaved(env);
  if ('unreadable' in loaded) {
    die(`${credentialsFile(env)} can't be read (${loaded.unreadable}). Run phantom settings chatgpt logout to delete it, then phantom settings chatgpt login.`, 'chatgpt_credentials_invalid');
  }
  return loaded.saved;
}

const hasTokens = (saved: Registration | Credentials | null): saved is Credentials =>
  Boolean(saved && 'refresh_token' in saved && saved.refresh_token && 'access_token' in saved && saved.access_token);

export function saveCredentials(env: Env, account: Credentials): void {
  writePrivate(env, credentialsFile(env), JSON.stringify(account, null, 2) + '\n');
}

function dropTokens(env: Env, account: Registration): void {
  const { email, issuer, subject, client_id, ext_agent_host_id } = account;
  writePrivate(env, credentialsFile(env), JSON.stringify({ email, issuer, subject, client_id, ext_agent_host_id }, null, 2) + '\n');
}

export function readSession(env: Env, now = Date.now()): Exclude<Session, { kind: 'refresh-failed' }> {
  const saved = readSaved(env);
  if (!hasTokens(saved)) return { kind: 'signed-out' };
  if (!saved.scopes.includes(PLAN_SCOPE)) return { kind: 'plan-off', account: saved };
  const runsOut = Date.parse(saved.saved_at) + saved.expires_in * 1000;
  return runsOut - now > REFRESH_EARLY ? { kind: 'signed-in', account: saved } : { kind: 'expired', account: saved };
}

const refreshing = new Map<string, Promise<Session>>();

export async function currentSession(env: Env, now = Date.now()): Promise<Session> {
  const session = readSession(env, now);
  if (session.kind !== 'expired') return session;
  const file = credentialsFile(env);
  const running = refreshing.get(file);
  if (running) return running;
  const done = refreshUnderLock(env, session.account).finally(() => refreshing.delete(file));
  refreshing.set(file, done);
  return done;
}

/**
 * Refreshes while holding `refresh.lock`, so one process at a time spends the
 * refresh token. OpenAI replaces the refresh token on each refresh, so a second
 * process refreshing with the old one could be told to sign in again
 * (https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions#refreshing-tokens).
 */
async function refreshUnderLock(env: Env, expired: Credentials): Promise<Session> {
  const lock = await takeRefreshLock(env);
  if (!lock) return { kind: 'expired', account: expired };
  try {
    const latest = readSaved(env);
    if (!hasTokens(latest)) return { kind: 'signed-out' };
    if (latest.access_token !== expired.access_token) return readSession(env);
    return await refresh(env, latest);
  } finally {
    releaseRefreshLock(env, lock);
  }
}

type RefreshLock = { pid: number; started_at: number };

async function takeRefreshLock(env: Env): Promise<RefreshLock | null> {
  const file = lockFile(env);
  makePrivateFolder(env, folder(env));
  const giveUpAt = Date.now() + LOCK_WAIT;
  for (;;) {
    const mine: RefreshLock = { pid: process.pid, started_at: Date.now() };
    try {
      writeFileSync(file, JSON.stringify(mine) + '\n', { flag: 'wx', mode: 0o600 });
      return mine;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const stale = staleLockText(file);
    if (stale !== null) {
      moveStaleLockAside(file, stale);
      continue;
    }
    if (Date.now() >= giveUpAt) return null;
    await new Promise((r) => setTimeout(r, LOCK_POLL));
  }
}

function staleLockText(file: string): string | null {
  let text: string;
  let modifiedAt: number;
  try {
    text = readFileSync(file, 'utf-8');
    modifiedAt = statSync(file).mtimeMs;
  } catch {
    return null;
  }
  const lock = parseLock(text);
  if (Date.now() - (lock?.started_at ?? modifiedAt) > LOCK_STALE_AFTER) return text;
  return lock !== null && !processRuns(lock.pid) ? text : null;
}

function moveStaleLockAside(file: string, staleText: string): void {
  const moved = `${file}.${process.pid}.${randomUUID()}`;
  try {
    renameSync(file, moved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (readFileSync(moved, 'utf-8') !== staleText) putBackLiveLock(moved, file);
  rmSync(moved, { force: true });
}

function putBackLiveLock(moved: string, file: string): void {
  try {
    linkSync(moved, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
}

function parseLock(text: string): RefreshLock | null {
  try {
    const lock = JSON.parse(text) as Partial<RefreshLock>;
    return typeof lock.pid === 'number' && typeof lock.started_at === 'number' ? { pid: lock.pid, started_at: lock.started_at } : null;
  } catch {
    return null;
  }
}

/** Signal 0 checks that a process exists without touching it. EPERM means it exists but belongs to another user. */
function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function releaseRefreshLock(env: Env, mine: RefreshLock): void {
  const file = lockFile(env);
  let held: RefreshLock | null;
  try {
    held = parseLock(readFileSync(file, 'utf-8'));
  } catch {
    return;
  }
  if (held?.pid === mine.pid && held.started_at === mine.started_at) rmSync(file, { force: true });
}

async function refresh(env: Env, account: Credentials): Promise<Session> {
  let answer: Response;
  try {
    answer = await fetch(OPENAI.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: account.client_id, refresh_token: account.refresh_token, resource: OPENAI.resource }),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT),
    });
  } catch {
    return { kind: 'refresh-failed', reason: 'could not reach auth.openai.com to refresh the ChatGPT sign-in' };
  }
  const body = (await answer.json().catch(() => ({}))) as Partial<TokenAnswer> & { error?: string };
  if (answer.ok && body.access_token && body.refresh_token) {
    const next = { ...account, ...tokenFields(body as TokenAnswer, account.scopes), id_token: body.id_token ?? account.id_token };
    saveCredentials(env, next);
    return readSession(env);
  }
  if (body.error && DEAD_REFRESH.has(body.error)) {
    dropTokens(env, account);
    return { kind: 'refresh-failed', reason: `the ChatGPT sign-in ended (${body.error}); run phantom settings chatgpt login` };
  }
  return { kind: 'refresh-failed', reason: `could not refresh the ChatGPT sign-in (HTTP ${answer.status}${body.error ? `, ${body.error}` : ''})` };
}

/** A token endpoint answer, as https://developers.openai.com/siwc/token-sharing-open-source/token-reference lists it. */
export type TokenAnswer = { access_token: string; refresh_token: string; id_token: string; token_type: string; expires_in: number; scope?: string };

export function tokenFields(t: TokenAnswer, scopesBefore: string[] = []) {
  return {
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    token_type: t.token_type ?? 'Bearer',
    expires_in: t.expires_in,
    scopes: t.scope ? t.scope.split(' ').filter(Boolean).sort() : scopesBefore,
    saved_at: new Date().toISOString(),
  };
}

export async function checkIdToken(idToken: string, expect: { clientId: string; nonce: string }): Promise<{ sub: string; email: string }> {
  const bad = (what: string): never => die(`OpenAI's sign-in answer failed a check (${what}), so phantom did not save it. Run phantom settings chatgpt login again.`, 'chatgpt_sign_in');
  const [head, payload, signature] = idToken.split('.');
  if (!head || !payload || !signature) bad('ID token shape');
  const header = JSON.parse(Buffer.from(head, 'base64url').toString()) as { alg?: string; kid?: string };
  if (header.alg !== 'RS256') bad('ID token algorithm');
  const { keys } = (await (await fetch(OPENAI.jwks, { signal: AbortSignal.timeout(30_000) })).json()) as { keys: Array<JsonWebKey & { kid?: string }> };
  const jwk = keys.find((k) => k.kid === header.kid) ?? bad('ID token key');
  if (!verify('RSA-SHA256', Buffer.from(`${head}.${payload}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'))) bad('ID token signature');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { iss?: string; aud?: string | string[]; exp?: number; nonce?: string; sub?: string; email?: string };
  if (claims.iss !== OPENAI.issuer) bad('issuer');
  if (!(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(expect.clientId)) bad('audience');
  if (!claims.exp || claims.exp * 1000 <= Date.now()) bad('expiry');
  if (claims.nonce !== expect.nonce) bad('nonce');
  if (!claims.sub) bad('subject');
  return { sub: claims.sub!, email: claims.email ?? '' };
}

export async function signOut(env: Env): Promise<{ revoked: boolean; wasSignedIn: boolean }> {
  const loaded = loadSaved(env);
  if ('unreadable' in loaded) {
    rmSync(credentialsFile(env), { force: true });
    return { revoked: false, wasSignedIn: true };
  }
  const saved = loaded.saved;
  if (!hasTokens(saved)) return { revoked: true, wasSignedIn: false };
  let revoked = false;
  for (let attempt = 0; attempt < 3 && !revoked; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 250 * attempt));
    const answer = await fetch(OPENAI.revoke, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: saved.refresh_token, token_type_hint: 'refresh_token', client_id: saved.client_id }),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    revoked = answer?.status === 200;
    if (answer && answer.status < 500 && !revoked) break;
  }
  dropTokens(env, saved);
  return { revoked, wasSignedIn: true };
}
