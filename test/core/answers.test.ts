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

  it('a 413 says the request was too large, not to check PHANTOM_BASE_URL', async () => {
    answer('Request Entity Too Large', 413);
    const err = await call().catch((e: Error) => e);
    expect(err).toMatchObject({ status: 413, message: 'Phantom AI refused the request as too large (HTTP 413).' });
  });

  it("a 429 page from Phantom AI's firewall says to wait, not to check PHANTOM_BASE_URL", async () => {
    answer('Too Many Requests', 429);
    const err = await call().catch((e: Error) => e);
    expect(err).toMatchObject({ status: 429, message: 'Phantom AI is getting too many requests from this network (HTTP 429). Wait a minute and try again.' });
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
  const nodeFailure = (code: string, message = 'getaddrinfo failed') => new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });
  const bunFailure = (code: string, message: string) => Object.assign(new TypeError(message), { code });
  const failWith = (err: unknown) => {
    globalThis.fetch = vi.fn().mockRejectedValue(err) as unknown as typeof fetch;
  };

  it.each([
    ['Bun, connection refused', bunFailure('ConnectionRefused', 'Unable to connect. Is the computer able to access the url?'), 'phantom could not connect to test.local. Check that you are online and that the address is right, then try again.'],
    ['Node, connection refused', nodeFailure('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:443'), 'phantom could not connect to test.local. Check that you are online and that the address is right, then try again.'],
    ['Bun, DNS failure', bunFailure('ENOTFOUND', 'getaddrinfo ENOTFOUND test.local'), 'phantom could not find test.local. Check that you are online and that the address is right, then try again.'],
    ['Node, DNS failure', nodeFailure('ENOTFOUND', 'getaddrinfo ENOTFOUND test.local'), 'phantom could not find test.local. Check that you are online and that the address is right, then try again.'],
    ['Bun, connection closed', bunFailure('ECONNRESET', 'The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()'), 'The connection to test.local closed before it answered. Check that you are online, then try again.'],
    ['Node, connection closed', nodeFailure('ECONNRESET', 'read ECONNRESET'), 'The connection to test.local closed before it answered. Check that you are online, then try again.'],
    ['Bun, self-signed certificate', bunFailure('DEPTH_ZERO_SELF_SIGNED_CERT', 'self signed certificate'), "phantom could not make a secure connection to test.local, because its certificate is not signed by an authority this computer trusts. A work network, a VPN or a wrong address can cause this. Try another network, or check the address."],
    ['Node, certificate chain', nodeFailure('SELF_SIGNED_CERT_IN_CHAIN', 'self-signed certificate in certificate chain'), "phantom could not make a secure connection to test.local, because its certificate is not signed by an authority this computer trusts. A work network, a VPN or a wrong address can cause this. Try another network, or check the address."],
    ['Bun, expired certificate', bunFailure('CERT_HAS_EXPIRED', 'certificate has expired'), 'phantom could not make a secure connection to test.local, because its certificate has expired. A work network, a VPN or a wrong address can cause this. Try another network, or check the address.'],
    ['Bun, certificate for another name', bunFailure('ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_CERT_ALTNAME_INVALID fetching "https://test.local/". For more information, pass `verbose: true` in the second argument to fetch()'), 'phantom could not make a secure connection to test.local, because its certificate is for a different name. A work network, a VPN or a wrong address can cause this. Try another network, or check the address.'],
    ['Node, certificate for another name', nodeFailure('ERR_TLS_CERT_ALTNAME_INVALID', "Hostname/IP does not match certificate's altnames"), 'phantom could not make a secure connection to test.local, because its certificate is for a different name. A work network, a VPN or a wrong address can cause this. Try another network, or check the address.'],
    ['a timeout of its own', new DOMException('The operation timed out.', 'TimeoutError'), 'test.local did not answer in time. Check that you are online, then try again.'],
    ['an abort', new DOMException('The operation was aborted.', 'AbortError'), 'The request to test.local stopped before it finished. Try again.'],
  ])('%s is a network_error that names the host and the fix', async (_, err, sentence) => {
    failWith(err);
    await expect(call()).rejects.toMatchObject({ code: 'network_error', message: sentence });
  });

  it('keeps request_timeout when the request runs past its own deadline', async () => {
    globalThis.fetch = vi.fn((_url: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError'))))) as unknown as typeof fetch;
    await expect(request('GET', '/key/balance', 'key', undefined, 'https://test.local', {}, 5)).rejects.toMatchObject({ code: 'request_timeout' });
  });

  it('says so for a failure with no reason, and names the reason when it is not a plain connection failure', () => {
    expect(explainNetworkError(new TypeError('fetch failed'), 'phantom.codes')).toBe('phantom could not reach phantom.codes. Check that you are online, then try again.');
    expect(explainNetworkError(nodeFailure('UND_ERR_X', 'unexpected redirect'), 'phantom.codes')).toBe('phantom could not reach phantom.codes (unexpected redirect). Check that you are online, then try again.');
  });

  it('leaves every other error alone', () => {
    expect(explainNetworkError(new Error('boom'), 'phantom.codes')).toBeNull();
    expect(explainNetworkError(new TypeError('Invalid URL'), 'phantom.codes')).toBeNull();
    expect(explainNetworkError(bunFailure('ERR_INVALID_URL', 'fetch() URL is invalid'), 'phantom.codes')).toBeNull();
    expect(explainNetworkError(new DOMException('bad', 'SyntaxError'), 'phantom.codes')).toBeNull();
    expect(explainNetworkError('text', 'phantom.codes')).toBeNull();
  });

  it('handleError turns a raw fetch failure from any runtime into a network_error sentence', () => {
    for (const err of [nodeFailure('ENOTFOUND'), bunFailure('ConnectionRefused', 'Unable to connect. Is the computer able to access the url?')]) {
      let printed = '';
      expect(handleError(err, (s) => void (printed += s))).toBe(1);
      const { code, message } = JSON.parse(printed).error;
      expect(code).toBe('network_error');
      expect(message).toMatch(/^phantom could not (find|connect to) the server\. Check that you are online/);
    }
  });
});
