import { describe, it, expect, afterEach, vi } from 'vitest';
import { request as httpRequest } from 'node:http';
import { startProxy, type AgentProxy } from '../../src/agents/proxy.mts';
import { runToken } from '../../src/core/loopback.mts';

const realFetch = globalThis.fetch;
const TOKEN = runToken();
const auth = { authorization: `Bearer ${TOKEN}` };

function raw(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpRequest({ host: '127.0.0.1', port: u.port, path: u.pathname, method: 'POST', headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end('{}');
  });
}

function sse(chunks: string[], init: ResponseInit = {}) {
  const body = new ReadableStream({
    start(c) {
      for (const s of chunks) c.enqueue(new TextEncoder().encode(s));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip', 'x-phantom-cost-usd': '0.01' }, ...init });
}

describe('agents/proxy', () => {
  let proxy: AgentProxy | undefined;
  afterEach(async () => {
    globalThis.fetch = realFetch;
    await proxy?.close();
    proxy = undefined;
  });

  it('with a key: replaces the agent\'s auth, keeps the path, and streams the answer through', async () => {
    const upstream = vi.fn(async (_url: string, _init: RequestInit) => sse(['data: {"a":1}\n\n', 'data: [DONE]\n\n']));
    globalThis.fetch = upstream as unknown as typeof fetch;
    proxy = await startProxy({ upstream: 'https://phantom.test/codex/', auth: { kind: 'key', apiKey: 'sk-phantom-real' }, token: TOKEN });
    expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const r = await realFetch(`${proxy.url}/v1/responses?x=1`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'x-custom': 'yes' }, body: '{"model":"m","stream":true}' });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/event-stream');
    expect(r.headers.get('content-encoding')).toBeNull();
    expect(r.headers.get('x-phantom-cost-usd')).toBe('0.01');
    expect(await r.text()).toBe('data: {"a":1}\n\ndata: [DONE]\n\n');
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe('https://phantom.test/codex/v1/responses?x=1');
    const h = init.headers as Record<string, string>;
    expect(h.authorization).toBe('Bearer sk-phantom-real');
    expect(h['x-custom']).toBe('yes');
    expect(h.host).toBeUndefined();
    expect(new TextDecoder().decode(init.body as Uint8Array)).toBe('{"model":"m","stream":true}');

    await realFetch(`${proxy.url}/v1/messages`, { method: 'POST', headers: { 'x-api-key': TOKEN }, body: '{}' });
    const mh = upstream.mock.calls[1][1].headers as Record<string, string>;
    expect(mh['x-api-key']).toBe('sk-phantom-real');
    expect(mh.authorization).toBeUndefined();
    await realFetch(`${proxy.url}/v1/models`, { headers: auth });
    expect(JSON.stringify(upstream.mock.calls)).not.toContain(TOKEN);
    expect(upstream.mock.calls[2][1].body).toBeUndefined();
    expect(proxy.forwarded).toBe(3);
  });



  it('answers 502 when Phantom AI is unreachable, and stops the upstream call when the agent hangs up', async () => {
    let seen: AbortSignal | undefined;
    globalThis.fetch = vi.fn(async (_u: string, init: RequestInit) => {
      if (String(_u).endsWith('/fail')) throw new Error('getaddrinfo ENOTFOUND');
      seen = init.signal ?? undefined;
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: 1\n\n')); } }), { headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
    proxy = await startProxy({ upstream: 'https://phantom.test/coding-agent', auth: { kind: 'key', apiKey: 'sk-phantom-k' }, token: TOKEN });
    const down = await realFetch(`${proxy.url}/fail`, { method: 'POST', headers: auth, body: 'x' });
    expect(down.status).toBe(502);
    expect(((await down.json()) as { error: { message: string } }).error.message).toContain('ENOTFOUND');

    const ac = new AbortController();
    const r = await realFetch(`${proxy.url}/v1/chat/completions`, { method: 'POST', headers: auth, body: '{}', signal: ac.signal });
    const reader = r.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: 1\n\n');
    ac.abort();
    await vi.waitFor(() => expect(seen?.aborted).toBe(true));
  });

  it('tells the agent in a sentence when the computer is offline', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND phantom.test'), { code: 'ENOTFOUND' }) });
    }) as unknown as typeof fetch;
    proxy = await startProxy({ upstream: 'https://phantom.test/coding-agent', auth: { kind: 'key', apiKey: 'sk-phantom-k' }, token: TOKEN });
    const down = await realFetch(`${proxy.url}/v1/chat/completions`, { method: 'POST', headers: auth, body: '{}' });
    expect(down.status).toBe(502);
    const { message } = ((await down.json()) as { error: { message: string } }).error;
    expect(message).toBe('phantom could not find phantom.test. Check that you are online and that the address is right, then try again.');
  });

  it('refuses a body over 32 MB with a 413 and never forwards it', async () => {
    const upstream = vi.fn(async () => new Response('{}'));
    globalThis.fetch = upstream as unknown as typeof fetch;
    proxy = await startProxy({ upstream: 'https://phantom.test', auth: { kind: 'key', apiKey: 'sk-phantom-real' }, token: TOKEN });
    const r = await realFetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: auth, body: new Uint8Array(32 * 1024 * 1024 + 1) });
    expect(r.status).toBe(413);
    expect((await r.json()).error.message).toContain('32 MB');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('serves only the agent it started: refuses a wrong or missing token, a foreign Host, and any Origin', async () => {
    const upstream = vi.fn(async () => new Response('ok'));
    globalThis.fetch = upstream as unknown as typeof fetch;
    proxy = await startProxy({ upstream: 'https://phantom.test/claude-code', auth: { kind: 'key', apiKey: 'sk-phantom-real' }, token: TOKEN });
    const port = new URL(proxy.url).port;
    const at = `${proxy.url}/v1/messages`;

    const missing = await realFetch(at, { method: 'POST', body: '{}' });
    expect(missing.status).toBe(401);
    expect((await realFetch(at, { method: 'POST', headers: { authorization: 'Bearer wrong' }, body: '{}' })).status).toBe(401);
    expect((await realFetch(at, { method: 'POST', headers: { 'x-api-key': `${TOKEN}x` }, body: '{}' })).status).toBe(401);
    expect((await realFetch(at, { method: 'POST', headers: { authorization: `Bearer ${TOKEN.slice(1)}` }, body: '{}' })).status).toBe(401);

    const rebound = await raw(at, { host: `evil.test:${port}`, authorization: `Bearer ${TOKEN}` });
    expect(rebound.status).toBe(403);
    expect(rebound.body).toContain('127.0.0.1');
    expect((await raw(at, { host: `127.0.0.1:${Number(port) + 1}`, authorization: `Bearer ${TOKEN}` })).status).toBe(403);
    const fromPage = await raw(at, { host: `127.0.0.1:${port}`, origin: 'https://evil.test', authorization: `Bearer ${TOKEN}` });
    expect(fromPage.status).toBe(403);
    expect(fromPage.body).toContain('web pages');

    expect(upstream).not.toHaveBeenCalled();
    expect(proxy.rejected).toBe(7);
    expect((await raw(at, { host: `localhost:${port}`, 'x-api-key': TOKEN })).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
