// docs: What phantom on this computer tells the agent when an account answers 429 and phantom won't wait for it: which tier and account hit a limit, when it comes back if the account said so (the reset time in Z.ai's message, a Retry-After, or the ChatGPT plan's usage page, since that plan gives no reset time), and what to do. phantom never moves the tier to another account. It is sent as the error's message, which every agent shows, and as pi's footer notice. Also reads Phantom AI's own error message, which is already in plain words, for that footer
import { CHATGPT_PLAN } from './accounts.mts';
import { TIER_NAME, type Tier } from './config.mts';
import { shown } from './keys.mts';
import { retryAfterMs } from './retry-after.mts';

export type LimitAt = { tier: Tier; account: string; provider: string };

export type LimitReply = { body: string; message: string; advice: string; code: string | null };

const CHATGPT_USAGE_PAGE = 'https://chatgpt.com/settings/usage';

const USAGE_LIMIT_CODES = new Set(['subscription_sharing_usage_limit_exceeded', '1308', '1310', '1316', '1317', '1318', '1319', '1320', '1321']);

export const isUsageLimit = (code: string | null | undefined): boolean => USAGE_LIMIT_CODES.has(code ?? '');

const RESET_AT = /\breset(?:s)? at ([^\n]{1,40}?)\.?\s*$/i;

const MOST_QUOTED = 300;

export function limitReply(at: LimitAt, answer: { text: string; retryAfter: string | null; code?: string }, now: number = Date.now()): LimitReply {
  const fromBody = errorOf(answer.text);
  const error = { ...fromBody, code: fromBody.code ?? answer.code ?? null };
  const tier = TIER_NAME[at.tier];
  const account = shown(at.account);
  const atUsageLimit = isUsageLimit(error.code);
  const said = at.provider === CHATGPT_PLAN.provider ? null : (error.message ?? plainText(answer.text));
  const when = whenItComesBack(at, account, said, answer.retryAfter, now);
  const action = `Wait, or run phantom settings to pick another account for ${tier}.`;
  const message = `${tier}'s account ${account} ${atUsageLimit ? 'is at its usage limit' : 'answered 429: too many requests, or out of quota'}. ${when} ${action}`;
  const advice = `${atUsageLimit ? 'At its usage limit' : 'Answered 429: too many requests, or out of quota'}. ${when} ${action}`;
  return { body: JSON.stringify({ error: { type: 'rate_limit_error', code: error.code, message } }), message, advice, code: error.code };
}

function whenItComesBack(at: LimitAt, account: string, said: string | null, retryAfter: string | null, now: number): string {
  const resetAt = said?.match(RESET_AT)?.[1];
  if (resetAt) return `${account} says it resets at ${shown(resetAt)}.`;
  const wait = retryAfterMs(retryAfter, now);
  if (wait !== null && wait > 0) return `${account} asks to wait ${duration(wait)}.`;
  if (at.provider === CHATGPT_PLAN.provider) return `See what is left at ${CHATGPT_USAGE_PAGE}.`;
  if (said) return `${account} said: "${shown(said)}"`;
  return `${account} didn't say when it comes back.`;
}

const counted = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'}`;

function duration(ms: number): string {
  if (ms < 60_000) return counted(Math.ceil(ms / 1000), 'second');
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `about ${counted(minutes, 'minute')}`;
  return `about ${counted(Math.round(minutes / 60), 'hour')}`;
}

export function errorMessageOf(text: string): string | null {
  return errorOf(text).message;
}

function errorOf(text: string): { code: string | null; message: string | null } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { code: null, message: null };
  }
  const error = (parsed as { error?: unknown } | null)?.error;
  if (!error || typeof error !== 'object') return { code: null, message: null };
  const { code, message } = error as { code?: unknown; message?: unknown };
  return {
    code: typeof code === 'string' || typeof code === 'number' ? String(code) : null,
    message: typeof message === 'string' && message.trim() ? cut(message) : null,
  };
}

function plainText(text: string): string | null {
  const trimmed = text.trim();
  return trimmed && !trimmed.startsWith('{') ? cut(trimmed) : null;
}

function cut(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > MOST_QUOTED ? `${oneLine.slice(0, MOST_QUOTED)}...` : oneLine;
}
