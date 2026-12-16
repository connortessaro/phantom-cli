import { vi } from 'vitest';

export const BASE = 'https://test.local';

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export type Handler = (url: string, init: RequestInit) => Response | Promise<Response> | unknown;

export function stubFetch(handler: Handler) {
  const m = vi.fn(async (url: string | URL, init: RequestInit = {}) => handler(String(url), init));
  globalThis.fetch = m as unknown as typeof fetch;
  return m;
}

export function calls(m: ReturnType<typeof stubFetch>) {
  return m.mock.calls.map(([url, init]) => ({
    url: String(url),
    method: (init as RequestInit | undefined)?.method ?? 'GET',
    headers: ((init as RequestInit | undefined)?.headers ?? {}) as Record<string, string>,
    body: (init as RequestInit | undefined)?.body ? JSON.parse(String((init as RequestInit).body)) : undefined,
  }));
}

export function phantom(routes: Record<string, unknown>, baseUrl = BASE) {
  return stubFetch((url, init) => {
    const method = init.method ?? 'GET';
    const key = `${method} ${url.replace(baseUrl, '')}`;
    if (!(key in routes)) return json({ error: { code: 'not_found', message: key } }, 404);
    const r = routes[key];
    if (typeof r === 'function') return (r as (b: unknown, i: RequestInit) => unknown)(init.body ? JSON.parse(String(init.body)) : undefined, init);
    return json(r);
  });
}

