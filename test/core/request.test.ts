import { describe, it, expect, vi, afterEach } from 'vitest';
import { request, DEFAULT_BASE_URL, REQUEST_TIMEOUT_MS, httpsOnly, apiBase, apiError, fetchAnswer } from '../../src/core/request.mts';
import { PhantomApiError, CliError } from '../../src/core/errors.mts';

describe('core/request', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe('httpsOnly and apiBase', () => {
    it('allows https URL', () => {
      expect(httpsOnly('https://phantom.codes/v1')).toBe('https://phantom.codes/v1');
    });

    it('rejects http URL with CliError', () => {
      expect(() => httpsOnly('http://phantom.codes/v1')).toThrow(CliError);
    });

    it('rejects invalid URL with CliError', () => {
      expect(() => httpsOnly('not-a-url')).toThrow(CliError);
    });

    it('apiBase defaults to DEFAULT_BASE_URL when unset', () => {
      expect(DEFAULT_BASE_URL).toBe('https://phantom.codes/v1');
      expect(apiBase()).toBe(DEFAULT_BASE_URL);
    });

    it('apiBase uses explicit baseUrl parameter when given', () => {
      expect(apiBase('https://custom.api.local')).toBe('https://custom.api.local');
    });
  });

  describe('request()', () => {
    it('sends correct headers, method, and returns JSON', async () => {
      const mockResponse = { balance: 100 };
      globalThis.fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify(mockResponse), { status: 200 }));

      const result = await request<typeof mockResponse>('POST', '/key/balance', 'sk-test-key', { foo: 'bar' }, 'https://test.local');
      expect(result).toEqual(mockResponse);

      const [url, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(url).toBe('https://test.local/key/balance');
      expect(init.method).toBe('POST');
      expect(init.headers['Authorization']).toBe('Bearer sk-test-key');
      expect(init.headers['Content-Type']).toBe('application/json');
      expect(init.body).toBe(JSON.stringify({ foo: 'bar' }));
    });

    it('normalises 401 with string error message', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify(({ error: 'invalid_key' })), { status: 401 }));

      await expect(request('GET', '/key/balance', 'bad-key', undefined, 'https://test.local')).rejects.toMatchObject({
        name: 'PhantomApiError',
        status: 401,
        code: 'invalid_key',
        message: expect.stringContaining('does not accept this key'),
      });
    });

    it('shows a string error\'s detail as the message, keeping the error as the code', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify(({ error: 'invalid_condition', detail: 'The condition has no model name.' })), { status: 400 }));

      await expect(request('POST', '/key/route/test', 'sk-test', {}, 'https://test.local')).rejects.toMatchObject({
        status: 400,
        code: 'invalid_condition',
        message: 'The condition has no model name.',
      });
    });

    it('normalises 401 with structured error object', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify(({
          error: { code: 'unauthorized', message: 'Bearer token is invalid.' },
        })), { status: 401 }));

      await expect(request('GET', '/key/balance', 'bad-key', undefined, 'https://test.local')).rejects.toMatchObject({
        name: 'PhantomApiError',
        status: 401,
        code: 'unauthorized',
        message: 'Bearer token is invalid.',
      });
    });

    it('normalises 402 with status string code', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify(({ message: 'Out of credits' })), { status: 402 }));

      await expect(request('GET', '/key/balance', 'key', undefined, 'https://test.local')).rejects.toMatchObject({
        status: 402,
        code: '402',
      });
    });

    it('normalises 429 with status string code', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify(({ message: 'Too many requests' })), { status: 429 }));

      await expect(request('GET', '/key/balance', 'key', undefined, 'https://test.local')).rejects.toMatchObject({
        status: 429,
        code: '429',
      });
    });

    it('handles non-JSON error body gracefully', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => new Response('<html>Bad gateway</html>', { status: 500 }));

      await expect(request('GET', '/key/balance', 'key', undefined, 'https://test.local')).rejects.toMatchObject({
        status: 500,
        code: '500',
      });
    });
  });

  describe('request() timeout', () => {
    it('gives every call a deadline of REQUEST_TIMEOUT_MS', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify(({})), { status: 200 }));
      await request('GET', '/key/balance', 'key', undefined, 'https://test.local');
      const init = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1];
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(REQUEST_TIMEOUT_MS).toBe(30_000);
    });

    it('stops waiting for an answer that never comes and says which call stalled', async () => {
      globalThis.fetch = vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
      const stalled = request('GET', '/key/balance', 'key', undefined, 'https://test.local', {}, 20);
      await expect(stalled).rejects.toBeInstanceOf(CliError);
      await expect(stalled).rejects.toMatchObject({ code: 'request_timeout', message: expect.stringContaining('GET /key/balance') });
    });

    it('stops waiting for a body that never finishes', async () => {
      globalThis.fetch = vi.fn((_url: string, init: RequestInit) => Promise.resolve({
        ok: true,
        status: 200,
        text: () => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason))),
      })) as unknown as typeof fetch;
      await expect(request('GET', '/key/balance', 'key', undefined, 'https://test.local', {}, 20)).rejects.toMatchObject({ code: 'request_timeout' });
    });

    it('gives a stream its own lifetime after the response arrives', async () => {
      vi.useFakeTimers();
      const client = new AbortController();
      const upstream = new Response(new ReadableStream());
      const fetchStream = vi.fn(async (_url: string, _init: RequestInit) => upstream);
      globalThis.fetch = fetchStream as typeof fetch;
      try {
        const { res } = await fetchAnswer('https://test.local', { signal: client.signal }, 'POST /chat/completions', 20, 'stream');
        const signal = fetchStream.mock.calls[0][1].signal!;
        expect(res.bodyUsed).toBe(false);
        await vi.advanceTimersByTimeAsync(30);
        expect(signal.aborted).toBe(false);
        client.abort();
        expect(signal.aborted).toBe(true);
        await res.body?.cancel();
      } finally {
        vi.useRealTimers();
      }
    });

    it('turns a failed connection into a sentence', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed')) as unknown as typeof fetch;
      await expect(request('GET', '/key/balance', 'key', undefined, 'https://test.local')).rejects.toMatchObject({ code: 'network_error', message: expect.stringContaining('could not reach test.local') });
    });
  });

  describe('apiError()', () => {
    it('reads an error status with a null or non-object body as a plain HTTP error', () => {
      for (const body of [null, 'oops', 3]) expect(apiError(502, body)).toMatchObject({ status: 502, code: '502', message: 'HTTP 502' });
    });

    it('handles { error: { message } } without code', () => {
      const err = apiError(400, { error: { message: 'only message' } });
      expect(err.status).toBe(400);
      expect(err.code).toBe('400');
      expect(err.message).toBe('only message');
    });

    it('handles { error: { code } } without message', () => {
      const err = apiError(400, { error: { code: 'only_code' } });
      expect(err.status).toBe(400);
      expect(err.code).toBe('only_code');
      expect(err.message).toBe('HTTP 400');
    });

    it('handles string error { error: "bad" }: a code word stays the code', () => {
      const err = apiError(400, { error: 'bad' });
      expect(err.code).toBe('bad');
      expect(err.message).toBe('bad');
    });

    it('does not use a whole sentence as the code', () => {
      const sentence = 'This sign-in no longer works. Sign in again: run `phantom login` in the CLI, or sign in on /keys.';
      const err = apiError(401, { error: sentence });
      expect(err.code).toBe('http_401');
      expect(err.message).toBe(sentence);
    });

    it('handles purchase route errors { detail, code }', () => {
      const err = apiError(400, { detail: 'card declined', code: 'card_declined' });
      expect(err.code).toBe('card_declined');
      expect(err.message).toBe('card declined');
    });

    it('handles purchase route errors { detail } without code', () => {
      const err = apiError(400, { detail: 'something failed' });
      expect(err.code).toBe('400');
      expect(err.message).toBe('something failed');
    });
  });
});
