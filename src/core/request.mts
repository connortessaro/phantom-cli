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
  if (status === 413) return new PhantomApiError(status, String(status), `Phantom AI refused the request as too large (HTTP ${status}).`);
  if (status === 429) return new PhantomApiError(status, String(status), `Phantom AI is getting too many requests from this network (HTTP ${status}). Wait a minute and try again.`);
  const what = answer.kind === 'empty' ? 'an empty answer' : 'an error page instead of data';
  return new PhantomApiError(status, String(status), `Phantom AI sent ${what} (HTTP ${status}). Check PHANTOM_BASE_URL, and try again in a minute.`);
}

type NetworkFailure = 'dns' | 'refused' | 'unreachable' | 'closed' | 'certificate' | 'timeout' | 'aborted';

const FAILURE_BY_CODE: Readonly<Record<string, NetworkFailure>> = {
  ENOTFOUND: 'dns',
  EAI_AGAIN: 'dns',
  ECONNREFUSED: 'refused',
  ConnectionRefused: 'refused',
  ENETUNREACH: 'unreachable',
  EHOSTUNREACH: 'unreachable',
  FailedToOpenSocket: 'unreachable',
  ECONNRESET: 'closed',
  ConnectionClosed: 'closed',
  UND_ERR_SOCKET: 'closed',
  ETIMEDOUT: 'timeout',
  UND_ERR_CONNECT_TIMEOUT: 'timeout',
  TimeoutError: 'timeout',
  AbortError: 'aborted',
};

const CERTIFICATE_CODE = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|TLS/;

function failureOf(code: string): NetworkFailure | null {
  return FAILURE_BY_CODE[code] ?? (CERTIFICATE_CODE.test(code) ? 'certificate' : null);
}

function certificateProblem(code: string): string {
  if (code === 'CERT_HAS_EXPIRED') return 'its certificate has expired';
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return 'its certificate is for a different name';
  if (/SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(code)) return 'its certificate is not signed by an authority this computer trusts';
  return `its certificate failed a check (${code})`;
}

function fetchFailure(err: unknown): { code: string; reason: string } | null {
  if (err instanceof DOMException) return failureOf(err.name) ? { code: err.name, reason: err.message } : null;
  if (!(err instanceof TypeError)) return null;
  if (err.message === 'fetch failed') {
    const cause = (err.cause ?? {}) as { code?: string; message?: string };
    return { code: cause.code ?? '', reason: cause.message ?? '' };
  }
  const bunCode = (err as { code?: unknown }).code;
  return typeof bunCode === 'string' && failureOf(bunCode) ? { code: bunCode, reason: err.message } : null;
}

export function explainNetworkError(err: unknown, host: string): string | null {
  const failure = fetchFailure(err);
  if (!failure) return null;
  const kind = failureOf(failure.code);
  switch (kind) {
    case 'dns':
      return `phantom could not find ${host}. Check that you are online and that the address is right, then try again.`;
    case 'refused':
      return `phantom could not connect to ${host}. Check that you are online and that the address is right, then try again.`;
    case 'closed':
      return `The connection to ${host} closed before it answered. Check that you are online, then try again.`;
    case 'certificate':
      return `phantom could not make a secure connection to ${host}, because ${certificateProblem(failure.code)}. A work network, a VPN or a wrong address can cause this. Try another network, or check the address.`;
    case 'timeout':
      return `${host} did not answer in time. Check that you are online, then try again.`;
    case 'aborted':
      return `The request to ${host} stopped before it finished. Try again.`;
    case 'unreachable':
      return `phantom could not reach ${host}. Check that you are online, then try again.`;
    case null:
      return `phantom could not reach ${host}${failure.reason ? ` (${failure.reason})` : ''}. Check that you are online, then try again.`;
    default: {
      const unhandled: never = kind;
      return unhandled;
    }
  }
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
  invalid_key: "Phantom AI does not accept this computer's Phantom key. It may be revoked or expired; phantom makes a new one when it next asks for a tier.",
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
