import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { DOCS_URL } from '../../src/cli/docs.mts';
import { BASE, calls, json, stubFetch } from '../helpers/fetch.ts';
import { cleanDirs, cli, tenv } from '../helpers/env.ts';

vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const spawn = vi.fn(() => Object.assign(new EventEmitter(), { unref: () => {} }));
  return { ...orig, spawn, default: { ...orig, spawn } };
});

const realFetch = globalThis.fetch;

const COMMIT = 'abc1234def567890abc1234def567890abc12345';

function service(health: () => Response, version: () => Response = () => json({ service: 'phantom', commit: COMMIT })) {
  return stubFetch((url) => {
    if (url === `${BASE}/api/health`) return health();
    if (url === `${BASE}/api/version`) return version();
    return json({ error: { code: 'not_found', message: url } }, 404);
  });
}

const healthy = () => json({ status: 'ok', database: 'connected' });

beforeEach(() => {
  cleanDirs();
  vi.mocked(spawn).mockClear();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  cleanDirs();
});

describe('phantom status', () => {
  it('says Phantom AI is up, with its commit, and exits 0', async () => {
    service(healthy);
    const r = await cli(['status'], tenv());
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({ up: true, url: BASE, commit: COMMIT });
    const table = await cli(['status', '--table'], tenv());
    expect(table.out).toContain(COMMIT.slice(0, 7));
    expect(table.out).not.toContain(COMMIT);
  });

  it('asks the site of PHANTOM_BASE_URL, with no key, even when one is set', async () => {
    const fetched = service(healthy);
    await cli(['status'], tenv({ PHANTOM_BASE_URL: `${BASE}/v1`, PHANTOM_API_KEY: 'sk-phantom-never-sent' }));
    const sent = calls(fetched);
    expect(sent.map((c) => c.url).sort()).toEqual([`${BASE}/api/health`, `${BASE}/api/version`]);
    expect(JSON.stringify(sent)).not.toContain('sk-phantom-never-sent');
  });

  it('is up with no commit when the version check fails', async () => {
    service(healthy, () => json({ error: 'nope' }, 500));
    const r = await cli(['status'], tenv());
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ up: true, commit: null });
  });

  it('is up with no commit when the version check is unreachable', async () => {
    stubFetch((url) => {
      if (url.endsWith('/api/health')) return healthy();
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    });
    const r = await cli(['status'], tenv());
    expect(r.json()).toMatchObject({ up: true, commit: null });
  });

  it.each([
    ['a JSON error', () => json({ status: 'degraded', error: 'The database did not answer.' }, 503)],
    ['an error page', () => new Response('<html>Bad gateway</html>', { status: 502 })],
    ['JSON with no message', () => json({}, 500)],
  ])('is down, and exits 1, when health answers with %s', async (_, health) => {
    service(health);
    const r = await cli(['status'], tenv());
    expect(r.code).toBe(1);
    expect(r.json()).toMatchObject({ up: false, url: BASE });
    expect(typeof r.json().reason).toBe('string');
  });

  it('carries the JSON error into the reason', async () => {
    service(() => json({ status: 'degraded', error: 'The database did not answer.' }, 503));
    expect((await cli(['status'], tenv())).json().reason).toContain('The database did not answer.');
  });

  it("is down, and exits 1, when Phantom AI can't be reached", async () => {
    stubFetch(() => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    });
    const r = await cli(['status'], tenv());
    expect(r.code).toBe(1);
    expect(r.json()).toMatchObject({ up: false });
  });

  it('turns an error the runtime names its own way into a reason', async () => {
    stubFetch(() => {
      throw new Error('Unable to connect');
    });
    const r = await cli(['status'], tenv());
    expect(r.code).toBe(1);
    expect(r.json().reason).toContain('Unable to connect');
  });

  it('says to check PHANTOM_BASE_URL instead of claiming Phantom AI is down when health answers 404', async () => {
    service(() => new Response('Not Found', { status: 404 }));
    const r = await cli(['status'], tenv());
    expect(r.code).toBe(1);
    expect(r.json().reason).toContain('HTTP 404');
    expect(r.json().reason).toContain('PHANTOM_BASE_URL');
    expect(r.json().reason).not.toContain('is down');
  });

  it('refuses a plain http PHANTOM_BASE_URL', async () => {
    const fetched = service(healthy);
    const r = await cli(['status'], tenv({ PHANTOM_BASE_URL: 'http://localhost:3000/v1' }));
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('base_url_insecure');
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe('phantom docs', () => {
  it('only prints the link without a terminal', async () => {
    const r = await cli(['docs'], tenv());
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({ url: DOCS_URL, opened: false });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('opens the link in the browser at a terminal', async () => {
    const r = await cli(['docs'], tenv(), { isTTY: true, stdoutIsTTY: true });
    expect(r.code).toBe(0);
    expect(r.out).toContain(DOCS_URL);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(spawn).mock.calls[0])).toContain(DOCS_URL);
  });
});
