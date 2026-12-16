import { describe, it, expect, vi, afterEach } from 'vitest';
import { request, explainNetworkError } from '../../src/core/request.mts';
import { handleError } from '../../src/core/helpers.mts';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const answer = (body: string, status: number) => {
  globalThis.fetch = vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
};
const call = () => request('GET', '/key/balance', 'key', undefined, 'https://test.local');

describe('an answer that is not JSON', () => {
  it('a 502 web page reads as "not answering", not as a JSON syntax error', async () => {
    answer('<html><body>502 Bad Gateway</body></html>', 502);
    const err = await call().catch((e: Error) => e);
    expect(err).toMatchObject({ status: 502, message: 'Phantom AI is not answering right now (HTTP 502). Wait a minute and try again.' });
    expect((err as Error).message).not.toContain('Unexpected token');
  });

  it('another status with a web page says it got a page, and points at PHANTOM_BASE_URL', async () => {
    answer('<html>Not found</html>', 404);
    await expect(call()).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/error page instead of data \(HTTP 404\).*PHANTOM_BASE_URL/) });
  });

  it('an empty error answer says so', async () => {
    answer('', 500);
    await expect(call()).rejects.toMatchObject({ status: 500, message: expect.stringContaining('an empty answer (HTTP 500)') });
  });

  it('a JSON error still reads as before', async () => {
    answer(JSON.stringify({ error: { code: 'invalid_key', message: 'Bad key.' } }), 401);
    await expect(call()).rejects.toMatchObject({ status: 401, code: 'invalid_key', message: 'Bad key.' });
  });

  it('a 200 with a page still comes back as an empty object', async () => {
    answer('<html>Sign in</html>', 200);
    await expect(call()).resolves.toEqual({});
  });
});

describe('offline', () => {
  const offline = (code: string, message = 'getaddrinfo failed') => new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });

  it('says phantom could not reach the host and to check the connection', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(offline('ENOTFOUND')) as unknown as typeof fetch;
    await expect(call()).rejects.toMatchObject({ code: 'network_error', message: 'phantom could not reach test.local. Check that you are online, then try again.' });
  });

  it('says so for a refused connection and for a failure with no reason', () => {
    expect(explainNetworkError(offline('ECONNREFUSED'))).toBe('phantom could not reach Phantom AI. Check that you are online, then try again.');
    expect(explainNetworkError(new TypeError('fetch failed'))).toContain('could not reach Phantom AI');
  });

  it('names the reason when it is not a plain connection failure', () => {
    expect(explainNetworkError(offline('UND_ERR_X', 'unexpected redirect'), 'phantom.codes')).toBe('phantom could not reach phantom.codes (unexpected redirect). Check that you are online, then try again.');
  });

  it('names a certificate problem', () => {
    expect(explainNetworkError(offline('UNABLE_TO_VERIFY_LEAF_SIGNATURE'))).toContain('secure connection');
  });

  it('leaves every other error alone', () => {
    expect(explainNetworkError(new Error('boom'))).toBeNull();
    expect(explainNetworkError(new TypeError('Invalid URL'))).toBeNull();
    expect(explainNetworkError('text')).toBeNull();
  });

  it('handleError turns a raw fetch failure from any caller into the same sentence', () => {
    let printed = '';
    const code = handleError(offline('ENOTFOUND'), (s) => void (printed += s));
    expect(code).toBe(1);
    expect(JSON.parse(printed).error).toMatchObject({ code: 'network_error', message: 'phantom could not reach Phantom AI. Check that you are online, then try again.' });
  });
});
