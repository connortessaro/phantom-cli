import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { vi } from 'vitest';

export const ISSUED_CLIENT = 'oaiapp_test_client';
export const PLAN_SCOPES = 'chatgpt.tokens.use.direct email offline_access openid profile resource.invoke';

/**
 * What GET /v1/models answers by default: a `models` array of `slug`,
 * `display_name` and `visibility`, the fields
 * https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference
 * names. One is hidden, which a model picker should not show.
 */
export const PLAN_MODELS = {
  models: [
    { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1 Sol', visibility: 'list' },
    { slug: 'gpt-6.1-sol-mini', display_name: 'GPT-6.1 Sol mini', visibility: 'list' },
    { slug: 'gpt-internal-eval', display_name: 'Internal', visibility: 'hide' },
  ],
};

type Pending = { challenge: string; nonce: string; clientId: string; redirectUri: string };

export type FakeOpenAI = {
  url: string;
  seen: Array<{ path: string; headers: IncomingMessage['headers']; form?: Record<string, string>; json?: Record<string, unknown> }>;
  issued: { access: string[]; refresh: string[] };
  behave: {
    scope: string;
    expiresIn: number;
    sub: string;
    email: string;
    refreshError?: string;
    refreshStatus?: number;
    responses?: { status: number; body: unknown; requestId?: string; retryAfter?: string };
    events?: Array<string | ({ type: string } & Record<string, unknown>)>;
    models?: { status: number; body: unknown };
    revokeStatus?: number;
    exchangeStatus?: number;
    forgeIdToken?: boolean;
    idClaims?: Record<string, unknown>;
  };
  approve(authorizeUrl: string, extra?: Record<string, string>): string;
  close(): Promise<void>;
};

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export const PLAN_CATALOG = {
  models: [
    {
      slug: 'gpt-6.1-sol',
      display_name: 'GPT-6.1-Sol',
      description: 'Previous generation model for coding and everyday work.',
      base_instructions: 'You are Codex, based on GPT-6.1-Sol.',
      context_window: 500000,
      max_context_window: 872000,
      auto_compact_token_limit: null,
      default_reasoning_level: 'low',
      supported_reasoning_levels: [{ effort: 'low', description: 'Fast responses with lighter reasoning' }, { effort: 'high', description: 'Greater reasoning depth for complex problems' }],
      visibility: 'list',
      tool_mode: 'code_mode_only',
      use_responses_lite: true,
      upgrade: null,
      availability_nux: { message: 'Maximize usage with GPT-6.1 Sol.' },
    },
    { slug: 'codex-auto-review', display_name: 'Codex Auto Review', base_instructions: 'Review.', context_window: 272000, visibility: 'hide', tool_mode: null, use_responses_lite: false, upgrade: { model: 'gpt-6.2-sol' }, availability_nux: null },
  ],
};

export const PLAN_MODELS_ETAG = 'W/"44be50d806446ccea58ec55416ee7883"';

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => resolve(s));
  });
}

/**
 * The function and custom tools a Responses body lists loose at the top of
 * `tools`, by name. The ChatGPT plan takes them only inside a namespace or an
 * `additional_tools` input item, and answers 400
 * subscription_sharing_unsupported_capability otherwise:
 * https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
 * and https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery
 */
function looseTools(body: Record<string, unknown> | undefined): string[] {
  const tools = Array.isArray(body?.tools) ? (body.tools as Array<{ type?: string; name?: string }>) : [];
  return tools.filter((t) => t.type === 'function' || t.type === 'custom').map((t) => String(t.name));
}

export async function startFakeOpenAI(): Promise<FakeOpenAI> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const kid = 'fake-key-1';
  const codes = new Map<string, Pending>();
  let liveRefresh = '';
  let liveAccess = '';

  const fake: FakeOpenAI = {
    url: '',
    seen: [],
    issued: { access: [], refresh: [] },
    behave: { scope: PLAN_SCOPES, expiresIn: 3600, sub: 'user-sub-1', email: 'connor@example.com' },
    approve(authorizeUrl, extra = {}) {
      const u = new URL(authorizeUrl);
      const p = u.searchParams;
      const code = 'code_' + randomBytes(8).toString('hex');
      const clientId = p.get('client_id') === 'dynamic_agent_client' ? ISSUED_CLIENT : p.get('client_id')!;
      codes.set(code, { challenge: p.get('code_challenge')!, nonce: p.get('nonce')!, clientId, redirectUri: p.get('redirect_uri')! });
      const back = new URL(p.get('redirect_uri')!);
      back.searchParams.set('code', code);
      back.searchParams.set('state', p.get('state')!);
      back.searchParams.set('scope', fake.behave.scope);
      if (p.get('client_id') === 'dynamic_agent_client') back.searchParams.set('client_id', ISSUED_CLIENT);
      for (const [k, v] of Object.entries(extra)) {
        if (v === '') back.searchParams.delete(k);
        else back.searchParams.set(k, v);
      }
      return back.href;
    },
    close: () => new Promise((r) => server.close(() => r())),
  };

  function idToken(clientId: string, nonce: string): string {
    const header = b64url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
    const now = Math.floor(Date.now() / 1000);
    const payload = b64url(JSON.stringify({ iss: 'https://auth.openai.com', aud: [clientId], sub: fake.behave.sub, email: fake.behave.email, nonce, iat: now, exp: now + 3600, ...fake.behave.idClaims }));
    const sig = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(fake.behave.forgeIdToken ? other : privateKey);
    return `${header}.${payload}.${b64url(sig)}`;
  }

  function tokens(clientId: string, nonce: string) {
    liveAccess = 'at_' + randomBytes(16).toString('hex');
    liveRefresh = 'rt_' + randomBytes(16).toString('hex');
    fake.issued.access.push(liveAccess);
    fake.issued.refresh.push(liveRefresh);
    return { access_token: liveAccess, refresh_token: liveRefresh, id_token: idToken(clientId, nonce), token_type: 'Bearer', expires_in: fake.behave.expiresIn, scope: fake.behave.scope, earliest_refresh_at: 0 };
  }

  const send = (res: import('node:http').ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(body === '' ? '' : JSON.stringify(body));
  };

  const server: Server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const raw = await readBody(req);
    const form = (req.headers['content-type'] ?? '').includes('x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(raw)) : undefined;
    const json = (req.headers['content-type'] ?? '').includes('json') && raw ? JSON.parse(raw) : undefined;
    fake.seen.push({ path, headers: req.headers, form, json });

    if (path === '/.well-known/jwks.json') return send(res, 200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] });
    if (path === '/api/accounts/oauth/token' && form?.grant_type === 'authorization_code') {
      if (fake.behave.exchangeStatus) return send(res, fake.behave.exchangeStatus, { error: 'invalid_grant' });
      const p = codes.get(form.code);
      codes.delete(form.code);
      const challenge = b64url(createHash('sha256').update(form.code_verifier ?? '').digest());
      if (!p || p.challenge !== challenge || p.clientId !== form.client_id || p.redirectUri !== form.redirect_uri || form.resource !== 'https://api.openai.com/v1') {
        return send(res, 400, { error: 'invalid_grant' });
      }
      return send(res, 200, tokens(p.clientId, p.nonce));
    }
    if (path === '/api/accounts/oauth/token' && form?.grant_type === 'refresh_token') {
      if (fake.behave.refreshStatus) return send(res, fake.behave.refreshStatus, { detail: 'upstream down' });
      if (fake.behave.refreshError) return send(res, 400, { error: fake.behave.refreshError });
      if (form.refresh_token !== liveRefresh || form.client_id !== ISSUED_CLIENT || form.resource !== 'https://api.openai.com/v1' || form.scope) {
        return send(res, 400, { error: 'invalid_grant' });
      }
      const { id_token: _drop, ...rest } = tokens(form.client_id, '');
      return send(res, 200, rest);
    }
    if (path === '/api/accounts/oauth/revoke') {
      if (form?.token === liveRefresh) liveRefresh = '';
      return send(res, fake.behave.revokeStatus ?? 200, '');
    }
    if (path === '/v1/responses') {
      if (req.headers.authorization !== `Bearer ${liveAccess}`) return send(res, 401, { error: { code: 'subscription_sharing_invalid_user', message: 'bad token' } });
      const r = fake.behave.responses;
      if (r) return send(res, r.status, r.body, { ...(r.requestId && { 'x-request-id': r.requestId }), ...(r.retryAfter && { 'retry-after': r.retryAfter }) });
      const loose = looseTools(json);
      if (loose.length) {
        return send(res, 400, { error: { type: 'invalid_request_error', code: 'subscription_sharing_unsupported_capability', param: 'tools', message: `Not in a namespace or additional_tools: ${loose.join(', ')}` } });
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-models-etag': PLAN_MODELS_ETAG });
      if (fake.behave.events) {
        for (const event of fake.behave.events) {
          const text = typeof event === 'string' ? event : `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
          const half = Math.floor(text.length / 2);
          res.write(text.slice(0, half));
          res.write(text.slice(half));
        }
        res.end();
        return;
      }
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello from the plan"}\n\n');
      res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
      return;
    }
    if (path === '/v1/models' && req.method === 'GET') {
      if (req.headers.authorization !== `Bearer ${liveAccess}`) return send(res, 401, { error: { code: 'subscription_sharing_invalid_user', message: 'bad token' } });
      const m = fake.behave.models;
      return m ? send(res, m.status, m.body) : send(res, 200, PLAN_MODELS, { etag: PLAN_MODELS_ETAG });
    }
    send(res, 404, { error: 'not_found', path });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

export async function signIn(
  env: Record<string, string | undefined>,
  fake: FakeOpenAI,
  realFetch: typeof fetch,
  onLink: (url: URL) => Record<string, string> | void = () => {},
  options: { browser?: boolean; tty?: boolean; approve?: boolean } = {},
) {
  const { run } = await import('../../src/cli/run.mts');
  let out = '';
  let err = '';
  let visited = false;
  const code = await run(['settings', 'chatgpt', 'login', ...(options.browser ? [] : ['--no-browser'])], env, {
    stdout: (s) => void (out += s),
    stderr: (s) => {
      err += s;
      const link = s.match(/https:\/\/auth\.openai\.com\/api\/accounts\/authorize\?\S+/);
      if (link && !visited && options.approve !== false) {
        visited = true;
        const extra = onLink(new URL(link[0])) ?? {};
        void realFetch(fake.approve(link[0], extra)).then((r) => r.text());
      }
    },
    ...(options.tty ? { isTTY: true, stdoutIsTTY: true } : {}),
  });
  return { code, out, err };
}

export function routeFetch(fake: FakeOpenAI, realFetch: typeof fetch, other: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const m = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith('https://auth.openai.com/') || url.startsWith('https://api.openai.com/')) {
      return realFetch(fake.url + new URL(url).pathname + new URL(url).search, init);
    }
    if (url.startsWith('http://127.0.0.1')) return realFetch(url, init);
    return other(url, init);
  });
  globalThis.fetch = m as unknown as typeof fetch;
  return m;
}
