import type { RequestRecord } from '../../src/local/request-log.mts';

export const RUN_TOKEN = 'planted-run-token-placeholder';

export function recordLine(r: RequestRecord): string {
  const status = {
    ok: String(r.status),
    'upstream-error': String(r.status),
    'stream-failed': `${r.status} stream-failed`,
    'client-closed': 'client-closed',
    unreachable: '502',
    'not-signed-in': '503 not-signed-in',
  }[r.outcome];
  const tokens = r.tokens ? ` tokens=${r.tokens.in}+${r.tokens.out}` : '';
  const code = r.code ? ` code=${r.code}` : '';
  return `${r.at} picked=${r.picked} reason=${r.reason} account=${r.account} model=${r.model} status=${status}${code}${tokens} ms=${r.ms.total}`;
}

export const asAgent = (url: string, init: RequestInit = {}) => fetch(url, { ...init, headers: { authorization: `Bearer ${RUN_TOKEN}`, ...(init.headers as Record<string, string> | undefined) } });
