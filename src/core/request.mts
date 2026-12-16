// docs: Calls to Phantom's server: `apiBase` (the PHANTOM_BASE_URL it is given, https only, or phantom.codes), `request` with a Bearer key and a 30-second deadline, `fetchAnswer`, and the sentences for its error answers and for a network that won't connect
import { PhantomApiError, die } from './errors.mts';

export const DEFAULT_BASE_URL = 'https://phantom.codes/v1';

export const REQUEST_TIMEOUT_MS = 30_000;

export type Answer = { json: unknown; kind: 'json' | 'empty' | 'text' };

async function readAnswer(res: Response): Promise<Answer> {
  const text = await res.text();
  if (text.trim() === '') return { json: {}, kind: 'empty' };
  try {
    return { json: JSON.parse(text), kind: 'json' };
  } catch {
    return { json: {}, kind: 'text' };
  }
}

export function answerError(status: number, answer: Answer): PhantomApiError {
  if (answer.kind === 'json') return apiError(status, answer.json);
  if (status === 502 || status === 503 || status === 504) {
    return new PhantomApiError(status, String(status), `Phantom AI is not answering right now (HTTP ${status}). Wait a minute and try again.`);
  }
  const what = answer.kind === 'empty' ? 'an empty answer' : 'an error page instead of data';
  return new PhantomApiError(status, String(status), `Phantom AI sent ${what} (HTTP ${status}). Check PHANTOM_BASE_URL, and try again in a minute.`);
}

const UNREACHABLE = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);

export function explainNetworkError(err: unknown, host = 'Phantom AI'): string | null {
  if (!(err instanceof TypeError) || err.message !== 'fetch failed') return null;
  const cause = (err.cause ?? {}) as { code?: string; message?: string };
  const code = cause.code ?? '';
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) {
    return `phantom could not make a secure connection to ${host} (${code}). A work network or a VPN can cause this. Try another network.`;
  }
  if (UNREACHABLE.has(code) || !cause.message) return `phantom could not reach ${host}. Check that you are online, then try again.`;
  return `phantom could not reach ${host} (${cause.message}). Check that you are online, then try again.`;
}

export function fetchAnswer(url: string, init: RequestInit, label: string, timeoutMs?: number): Promise<{ res: Response; answer: Answer }>;
export function fetchAnswer(url: string, init: RequestInit, label: string, timeoutMs: number | undefined, mode: 'stream'): Promise<{ res: Response }>;
export async function fetchAnswer(url: string, init: RequestInit, label: string, timeoutMs = REQUEST_TIMEOUT_MS, mode?: 'stream'): Promise<{ res: Response; answer?: Answer }> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), Math.max(1, timeoutMs));
  timer.unref();
  const signal = init.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal;
  try {
    const res = await fetch(url, { ...init, signal });
    return mode === 'stream' ? { res } : { res, answer: await readAnswer(res) };
  } catch (err) {
    if (deadline.signal.aborted) {
      die(`Phantom AI did not answer ${label} within ${Math.max(1, Math.round(timeoutMs / 1000))} seconds. Check your connection and try again.`, 'request_timeout');
    }
    const sentence = explainNetworkError(err, new URL(url).host);
    if (sentence) die(sentence, 'network_error');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function request<T>(
  method: string,
  path: string,
  apiKey: string,
  body?: unknown,
  baseUrl?: string,
  headers: Record<string, string> = {},
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<T> {
  const { res, answer } = await fetchAnswer(
    `${apiBase(baseUrl)}${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
    `${method} ${path}`,
    timeoutMs,
  );
  if (!res.ok) throw answerError(res.status, answer);
  return answer.json as T;
}

export function apiBase(baseUrl?: string): string {
  return httpsOnly(baseUrl || DEFAULT_BASE_URL);
}

export function httpsOnly(baseUrl: string): string {
  let protocol = '';
  try {
    protocol = new URL(baseUrl).protocol;
  } catch {
    die(`PHANTOM_BASE_URL is not a web address: ${baseUrl}`, 'base_url_invalid');
  }
  if (protocol !== 'https:') {
    die(`PHANTOM_BASE_URL must start with https://, not ${baseUrl}. phantom sends your API key there, so it refuses plain http, even on localhost.`, 'base_url_insecure');
  }
  return baseUrl;
}

const CODE_SENTENCES: Record<string, string> = {
  invalid_key: 'Phantom AI does not accept this key. It may be mistyped, revoked or expired. Check the key in PHANTOM_API_KEY.',
};

export function apiError(status: number, json: unknown): PhantomApiError {
  json = json && typeof json === 'object' ? json : {};
  const err = (json as Record<string, unknown>).error;
  let code = String(status);
  let msg = `HTTP ${status}`;
  if (err && typeof err === 'object' && !Array.isArray(err)) {
    const e = err as Record<string, unknown>;
    code = typeof e.code === 'string' ? e.code : code;
    msg = typeof e.message === 'string' ? e.message : msg;
  } else if (typeof err === 'string') {
    const detail = (json as Record<string, unknown>).detail;
    msg = typeof detail === 'string' && detail ? detail : (CODE_SENTENCES[err] ?? err);
    code = /^[a-z][a-z0-9_]*$/.test(err) ? err : `http_${status}`;
  } else if (typeof (json as Record<string, unknown>).detail === 'string') {
    msg = (json as Record<string, string>).detail;
    const c = (json as Record<string, unknown>).code;
    if (typeof c === 'string' && c) code = c;
  }
  return new PhantomApiError(status, code, msg);
}
