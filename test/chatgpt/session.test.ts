import { localConfigPath, writeLocalConfig } from '../../src/local/config.mts';
import { STARTER } from '../helpers/fixtures.ts';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tenv, cli, cleanDirs } from '../helpers/env.ts';
import { startFakeOpenAI, routeFetch, signIn, ISSUED_CLIENT, type FakeOpenAI } from '../helpers/fake-openai.ts';
import { currentSession } from '../../src/chatgpt/session.mts';

vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const spawn = vi.fn(() => Object.assign(new EventEmitter(), { unref() {} }));
  return { ...orig, spawn, default: { ...orig, spawn } };
});

const cliError = (err: string) => JSON.parse(err.trim().split('\n').pop()!).error as { code: string; message: string };

// Sign in with ChatGPT against a fake auth.openai.com. The spec these follow:
// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
const realFetch = globalThis.fetch;
const HOUR = 3600_000;

const files = (env: Record<string, string | undefined>) => ({
  hostId: path.join(env.PHANTOM_STATE_DIR!, 'chatgpt', 'host-id'),
  credentials: path.join(env.PHANTOM_STATE_DIR!, 'chatgpt', 'credentials.json'),
  lock: path.join(env.PHANTOM_STATE_DIR!, 'chatgpt', 'refresh.lock'),
});
const saved = (env: Record<string, string | undefined>) => JSON.parse(readFileSync(files(env).credentials, 'utf8'));

async function chatgptShown(env: Record<string, string | undefined>) {
  if (!existsSync(localConfigPath(env))) writeLocalConfig(env, STARTER);
  return (await cli(['settings', 'show'], env)).json().chatgpt;
}

describe('chatgpt sign-in', () => {
  let fake: FakeOpenAI;
  beforeEach(async () => {
    fake = await startFakeOpenAI();
    routeFetch(fake, realFetch, () => new Response('not here', { status: 599 }));
  });
  afterEach(async () => {
    globalThis.fetch = realFetch;
    await fake.close();
    cleanDirs();
  });

  it('saves the host id before the browser opens, registers with PKCE, and saves the account at mode 600', async () => {
    const env = tenv();
    let link: URL | undefined;
    let hostIdAtLink = '';
    const r = await signIn(env, fake, realFetch, (url) => {
      link = url;
      hostIdAtLink = readFileSync(files(env).hostId, 'utf8').trim();
    });
    expect(r.code).toBe(0);
    const p = link!.searchParams;
    expect(p.get('client_id')).toBe('dynamic_agent_client');
    expect(p.get('agent_name_hint')).toBe('Phantom CLI');
    expect(p.get('ext_agent_host_id')).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(p.get('ext_agent_host_id')).toBe(hostIdAtLink);
    expect(p.get('scope')).toBe('openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
    expect(p.get('resource')).toBe('https://api.openai.com/v1');
    expect(p.get('response_type')).toBe('code');
    expect(p.get('code_challenge_method')).toBe('S256');
    expect(p.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);

    const account = saved(env);
    expect(statSync(files(env).credentials).mode & 0o777).toBe(0o600);
    expect(account).toMatchObject({
      email: 'connor@example.com', issuer: 'https://auth.openai.com', subject: 'user-sub-1', client_id: ISSUED_CLIENT,
      ext_agent_host_id: hostIdAtLink, access_token: fake.issued.access[0], refresh_token: fake.issued.refresh[0], token_type: 'Bearer', expires_in: 3600,
    });
    expect(account.scopes).toContain('chatgpt.tokens.use.direct');
    expect(Date.parse(account.saved_at)).toBeGreaterThan(Date.now() - 60_000);
    expect(fake.seen.find((s) => s.form?.grant_type === 'authorization_code')?.form?.client_id).toBe(ISSUED_CLIENT);
    for (const t of [...fake.issued.access, ...fake.issued.refresh]) expect(r.out + r.err).not.toContain(t);
    expect(JSON.parse(r.out)).toEqual({ signed_in: true, email: 'connor@example.com', plan_usage: true });
  });

  it('signs in again with the saved client id and the same host id, without the name hint', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    const hostId = readFileSync(files(env).hostId, 'utf8').trim();
    let again: URL | undefined;
    const r = await signIn(env, fake, realFetch, (url) => void (again = url));
    expect(r.code).toBe(0);
    expect(again!.searchParams.get('client_id')).toBe(ISSUED_CLIENT);
    expect(again!.searchParams.get('ext_agent_host_id')).toBe(hostId);
    expect(again!.searchParams.get('agent_name_hint')).toBeNull();
    expect(again!.searchParams.get('login_hint')).toBe('connor@example.com');
    expect(saved(env).access_token).toBe(fake.issued.access[1]);
  });

  it('refuses a callback with the wrong state, a declined consent, or a forged ID token, and saves no tokens', async () => {
    const env = tenv();
    const wrongState = await signIn(env, fake, realFetch, () => ({ state: 'not-the-one-sent' }));
    expect(wrongState.code).toBe(1);
    const declined = await signIn(env, fake, realFetch, () => ({ error: 'access_denied' }));
    expect(declined.code).toBe(1);
    expect(declined.err).toContain('declined');
    expect(fake.seen.filter((s) => s.form?.grant_type === 'authorization_code')).toEqual([]);
    fake.behave.forgeIdToken = true;
    const forged = await signIn(env, fake, realFetch);
    expect(forged.code).toBe(1);
    expect(existsSync(files(env).credentials)).toBe(false);
  });

  it('refuses an ID token for another attempt, another app, another issuer, or one already expired', async () => {
    const env = tenv();
    for (const idClaims of [{ nonce: 'another-attempt' }, { aud: ['oaiapp_someone_else'] }, { iss: 'https://auth.example.com' }, { exp: Math.floor(Date.now() / 1000) - 60 }]) {
      fake.behave.idClaims = idClaims;
      expect((await signIn(env, fake, realFetch)).code).toBe(1);
    }
    expect(existsSync(files(env).credentials)).toBe(false);
  });

  it('keeps the sign-in but leaves the plan off when OpenAI did not grant plan use', async () => {
    const env = tenv();
    fake.behave.scope = 'email offline_access openid profile';
    const r = await signIn(env, fake, realFetch);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ signed_in: true, email: 'connor@example.com', plan_usage: false });
    expect((await currentSession(env)).kind).toBe('plan-off');
    expect(await chatgptShown(env)).toMatchObject({ signed_in: true, plan_use: false });
  });

  it('tells a person at a terminal whether the ChatGPT plan can be used', async () => {
    const allowed = await signIn(tenv({ NO_COLOR: '1' }), fake, realFetch, () => {}, { tty: true });
    expect(allowed.code).toBe(0);
    expect(allowed.out).toContain("You're using your ChatGPT plan (connor@example.com)");
    fake.behave.scope = 'email offline_access openid profile';
    const refused = await signIn(tenv({ NO_COLOR: '1' }), fake, realFetch, () => {}, { tty: true });
    expect(refused.code).toBe(0);
    expect(refused.out).toContain('ChatGPT plan use was not allowed');
    expect(refused.out).toContain('phantom settings chatgpt login');
  });

  it('opens the ChatGPT page, and --no-browser only prints the link', async () => {
    vi.mocked(spawn).mockClear();
    const opened = await signIn(tenv(), fake, realFetch, () => {}, { browser: true });
    expect(opened.code).toBe(0);
    expect(vi.mocked(spawn).mock.calls.some((call) => JSON.stringify(call[1]).includes('https://auth.openai.com/api/accounts/authorize'))).toBe(true);
    vi.mocked(spawn).mockClear();
    const printed = await signIn(tenv(), fake, realFetch);
    expect(printed.code).toBe(0);
    expect(printed.err).toContain('https://auth.openai.com/api/accounts/authorize');
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });

  it('stops and saves nothing when the browser answer cannot finish the sign-in', async () => {
    const env = tenv();
    const cases: Array<[Record<string, string>, string]> = [
      [{ error: 'server_error' }, 'OpenAI stopped the sign-in (server_error)'],
      [{ code: '' }, 'The browser came back without a sign-in code'],
      [{ client_id: 'dynamic_agent_client' }, 'OpenAI did not finish registering Phantom CLI'],
    ];
    for (const [extra, sentence] of cases) {
      const r = await signIn(env, fake, realFetch, () => extra);
      expect(r.code).toBe(1);
      expect(cliError(r.err)).toMatchObject({ code: 'chatgpt_sign_in', message: expect.stringContaining(sentence) });
      expect(cliError(r.err).message).toContain('Nothing was saved');
      expect(existsSync(files(env).credentials)).toBe(false);
    }
    expect(fake.seen.filter((s) => s.form?.grant_type === 'authorization_code')).toEqual([]);
  });

  it('stops when OpenAI rejects the sign-in code, and saves nothing', async () => {
    const env = tenv();
    fake.behave.exchangeStatus = 400;
    const r = await signIn(env, fake, realFetch);
    expect(r.code).toBe(1);
    expect(cliError(r.err).message).toContain('OpenAI did not take the sign-in code (HTTP 400, invalid_grant)');
    expect(existsSync(files(env).credentials)).toBe(false);
  });

  it('refuses a second sign-in for a different account or a different app, and keeps the first', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    const first = saved(env);
    fake.behave.sub = 'user-sub-2';
    fake.behave.email = 'other@example.com';
    const otherAccount = await signIn(env, fake, realFetch);
    expect(otherAccount.code).toBe(1);
    expect(cliError(otherAccount.err).message).toContain('different ChatGPT account');
    expect(saved(env)).toEqual(first);
    fake.behave.sub = 'user-sub-1';
    fake.behave.email = 'connor@example.com';
    const otherApp = await signIn(env, fake, realFetch, () => ({ client_id: 'oaiapp_other' }));
    expect(otherApp.code).toBe(1);
    expect(cliError(otherApp.err).message).toContain('different app registration');
    expect(saved(env)).toEqual(first);
    for (const token of [...fake.issued.access, ...fake.issued.refresh]) expect(otherAccount.err + otherApp.err).not.toContain(token);
  });

  it('uses another local port when 1455 is already taken', async () => {
    const busy = createServer();
    await new Promise<void>((resolve, reject) => {
      busy.once('error', (err: NodeJS.ErrnoException) => (err.code === 'EADDRINUSE' ? resolve() : reject(err)));
      busy.listen(1455, '127.0.0.1', () => resolve());
    });
    try {
      let port = '';
      const r = await signIn(tenv(), fake, realFetch, (url) => {
        port = new URL(url.searchParams.get('redirect_uri')!).port;
      });
      expect(r.code).toBe(0);
      expect(port).not.toBe('');
      expect(port).not.toBe('1455');
    } finally {
      await new Promise<void>((resolve) => busy.close(() => resolve()));
    }
  });

  it('stops after 5 minutes with nothing saved when the browser never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const env = tenv();
      const running = signIn(env, fake, realFetch, () => {}, { approve: false });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      const r = await running;
      expect(r.code).toBe(1);
      expect(cliError(r.err).message).toContain('No answer from the browser within 5 minutes');
      expect(existsSync(files(env).credentials)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settings show: signed out with nothing saved, then signed in with the account, and never a token', async () => {
    const env = tenv();
    expect(await chatgptShown(env)).toEqual({ signed_in: false });
    await signIn(env, fake, realFetch);
    const r = await cli(['settings', 'show'], env);
    expect(r.json().chatgpt).toMatchObject({ signed_in: true, email: 'connor@example.com', plan_use: true });
    for (const t of [...fake.issued.access, ...fake.issued.refresh]) expect(r.out + r.err).not.toContain(t);
  });

  it('refreshes near expiry with the issued client id and the resource, and saves the new pair', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    const early = await currentSession(env, Date.now() + HOUR - 10 * 60_000);
    expect(early).toMatchObject({ kind: 'signed-in', account: { access_token: fake.issued.access[0] } });
    expect(fake.seen.filter((s) => s.form?.grant_type === 'refresh_token')).toEqual([]);

    const late = await currentSession(env, Date.now() + HOUR - 60_000);
    expect(late).toMatchObject({ kind: 'signed-in', account: { access_token: fake.issued.access[1] } });
    const form = fake.seen.find((s) => s.form?.grant_type === 'refresh_token')!.form!;
    expect(form).toEqual({ grant_type: 'refresh_token', client_id: ISSUED_CLIENT, refresh_token: fake.issued.refresh[0], resource: 'https://api.openai.com/v1' });
    expect(saved(env)).toMatchObject({ access_token: fake.issued.access[1], refresh_token: fake.issued.refresh[1] });
    expect(statSync(files(env).credentials).mode & 0o777).toBe(0o600);
  });

  it('a refresh token OpenAI no longer takes: clears the tokens, keeps the registration, and says to sign in again', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    fake.behave.refreshError = 'invalid_grant';
    const s = await currentSession(env, Date.now() + 2 * HOUR);
    expect(s.kind).toBe('refresh-failed');
    expect(s.kind === 'refresh-failed' && s.reason).toContain('phantom settings chatgpt login');
    expect(saved(env).refresh_token).toBeUndefined();
    expect(saved(env).client_id).toBe(ISSUED_CLIENT);
    expect((await currentSession(env)).kind).toBe('signed-out');
  });

  it('a server failure during refresh keeps the tokens for next time', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    fake.behave.refreshStatus = 503;
    const s = await currentSession(env, Date.now() + 2 * HOUR);
    expect(s.kind).toBe('refresh-failed');
    expect(saved(env).refresh_token).toBe(fake.issued.refresh[0]);
  });

  it('logout revokes the refresh token, clears the tokens, and keeps the client id and host id', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    const hostId = readFileSync(files(env).hostId, 'utf8');
    const r = await cli(['settings', 'chatgpt', 'logout'], env);
    expect(r.code).toBe(0);
    expect(fake.seen.find((s) => s.path === '/api/accounts/oauth/revoke')?.form).toEqual({ token: fake.issued.refresh[0], token_type_hint: 'refresh_token', client_id: ISSUED_CLIENT });
    expect(r.json()).toEqual({ signed_in: false, revoked: true });
    expect(saved(env)).toEqual({ email: 'connor@example.com', issuer: 'https://auth.openai.com', subject: 'user-sub-1', client_id: ISSUED_CLIENT, ext_agent_host_id: hostId.trim() });
    expect(readFileSync(files(env).hostId, 'utf8')).toBe(hostId);
    expect((await currentSession(env)).kind).toBe('signed-out');
  });

  it('logout with no ChatGPT sign-in says there was nothing to sign out of, and keeps its JSON', async () => {
    const env = tenv();
    const table = await cli(['settings', 'chatgpt', 'logout', '--table'], env);
    expect(table.code).toBe(0);
    expect(table.out).toContain('was not signed in to ChatGPT, so there was nothing to sign out of');
    expect(table.out).not.toContain('Signed out');
    expect((await cli(['settings', 'chatgpt', 'logout'], env)).json()).toEqual({ signed_in: false, revoked: true });
    expect(fake.seen.some((s) => s.path === '/api/accounts/oauth/revoke')).toBe(false);
  });

  it('logout clears the tokens even when OpenAI does not confirm the revocation, and says so', async () => {
    const env = tenv();
    await signIn(env, fake, realFetch);
    fake.behave.revokeStatus = 500;
    const r = await cli(['settings', 'chatgpt', 'logout'], env);
    expect(r.json()).toEqual({ signed_in: false, revoked: false });
    expect(r.err).toContain('chatgpt.com');
    expect(saved(env).refresh_token).toBeUndefined();
  });

  describe('a credential file that is cut short or hand-edited', () => {
    const corrupt = (env: Record<string, string | undefined>, text: string) => {
      mkdirSync(path.dirname(files(env).credentials), { recursive: true });
      writeFileSync(files(env).credentials, text, { mode: 0o600 });
      writeLocalConfig(env, STARTER);
    };

    it('stops settings show with the file path and the command that clears it', async () => {
      const env = tenv();
      corrupt(env, '{"client_id": "app", "refresh_tok');
      const r = await cli(['settings', 'show'], env);
      expect(r.code).toBe(1);
      expect(r.error().code).toBe('chatgpt_credentials_invalid');
      expect(r.error().message).toContain(files(env).credentials);
      expect(r.error().message).toContain('phantom settings chatgpt logout');
    });

    it('names the missing field when the JSON parses but tokens lack scopes', async () => {
      const env = tenv();
      corrupt(env, JSON.stringify({ subject: 's', client_id: 'c', access_token: 'a', refresh_token: 'r', saved_at: new Date().toISOString(), expires_in: 3600 }));
      const r = await cli(['settings', 'show'], env);
      expect(r.error().message).toContain('it has no scopes');
    });

    it('answers the agent picker with the same message, not an unhandled rejection', async () => {
      const env = tenv();
      corrupt(env, 'not json');
      const r = await cli([], env, { isTTY: true, keys: [] });
      expect(r.code).toBe(1);
      expect(r.err).toContain(files(env).credentials);
    });

    it('lets logout delete it, so login works again', async () => {
      const env = tenv();
      corrupt(env, 'not json');
      const r = await cli(['settings', 'chatgpt', 'logout'], env);
      expect(r.code).toBe(0);
      expect(existsSync(files(env).credentials)).toBe(false);
      expect(fake.seen.filter((call) => call.path === '/api/accounts/oauth/revoke')).toEqual([]);
      expect(r.err).toContain('OpenAI did not confirm');
    });
  });

  describe('refresh lock, shared by every phantom process on this computer', () => {
    const refreshCalls = () => fake.seen.filter((s) => s.form?.grant_type === 'refresh_token');
    const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid!;

    it('two processes refreshing at once send one refresh, and both get the new token', async () => {
      const env = tenv();
      await signIn(env, fake, realFetch);
      vi.resetModules();
      const first = await import('../../src/chatgpt/session.mts');
      vi.resetModules();
      const second = await import('../../src/chatgpt/session.mts');
      expect(first.currentSession).not.toBe(second.currentSession);

      const late = Date.now() + 2 * HOUR;
      const [a, b] = await Promise.all([first.currentSession(env, late), second.currentSession(env, late)]);
      expect(refreshCalls()).toHaveLength(1);
      expect(a).toMatchObject({ kind: 'signed-in', account: { access_token: fake.issued.access[1] } });
      expect(b).toMatchObject({ kind: 'signed-in', account: { access_token: fake.issued.access[1] } });
      expect(saved(env).refresh_token).toBe(fake.issued.refresh[1]);
      expect(existsSync(files(env).lock)).toBe(false);
    });

    it('takes over a lock whose process is gone, one older than a minute, or an empty one left that long', async () => {
      const minuteAgo = (Date.now() - 61_000) / 1000;
      const stales: Array<(lock: string) => void> = [
        (lock) => writeFileSync(lock, JSON.stringify({ pid: deadPid(), started_at: Date.now() }), { mode: 0o600 }),
        (lock) => writeFileSync(lock, JSON.stringify({ pid: process.pid, started_at: Date.now() - 61_000 }), { mode: 0o600 }),
        (lock) => (writeFileSync(lock, '', { mode: 0o600 }), utimesSync(lock, minuteAgo, minuteAgo)),
      ];
      for (const leaveStaleLock of stales) {
        const env = tenv();
        await signIn(env, fake, realFetch);
        leaveStaleLock(files(env).lock);
        const before = refreshCalls().length;
        const s = await currentSession(env, Date.now() + 2 * HOUR);
        expect(s).toMatchObject({ kind: 'signed-in', account: { access_token: fake.issued.access.at(-1) } });
        expect(refreshCalls()).toHaveLength(before + 1);
        expect(readdirSync(path.dirname(files(env).lock)).sort()).toEqual(['credentials.json', 'host-id']);
      }
    });

    it('removes the lock after a refresh that fails', async () => {
      for (const fail of [{ refreshStatus: 503 }, { refreshError: 'invalid_grant' }]) {
        const env = tenv();
        await signIn(env, fake, realFetch);
        Object.assign(fake.behave, fail);
        expect((await currentSession(env, Date.now() + 2 * HOUR)).kind).toBe('refresh-failed');
        expect(existsSync(files(env).lock)).toBe(false);
        Object.assign(fake.behave, { refreshStatus: undefined, refreshError: undefined });
      }
    });

    it('a lock another process holds past the wait: Phantom AI serves this call, and the sign-in and its file stay as they were', async () => {
      const env = tenv();
      await signIn(env, fake, realFetch);
      const held = JSON.stringify({ pid: process.pid, started_at: Date.now() });
      writeFileSync(files(env).lock, held, { mode: 0o600 });
      const credentialsBefore = readFileSync(files(env).credentials, 'utf8');
      vi.useFakeTimers();
      try {
        const pending = currentSession(env, Date.now() + 2 * HOUR);
        await vi.advanceTimersByTimeAsync(11_000);
        expect((await pending).kind).toBe('expired');
      } finally {
        vi.useRealTimers();
      }
      expect(refreshCalls()).toEqual([]);
      expect(readFileSync(files(env).credentials, 'utf8')).toBe(credentialsBefore);
      expect(readFileSync(files(env).lock, 'utf8')).toBe(held);
      expect((await currentSession(env)).kind).toBe('signed-in');
    });

    it('the lock holds only the process id and start time, at mode 600, never a token', async () => {
      const env = tenv();
      await signIn(env, fake, realFetch);
      const routed = globalThis.fetch;
      let lockText = '';
      let lockMode = 0;
      globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
        if (String(input) === 'https://auth.openai.com/api/accounts/oauth/token') {
          lockText = readFileSync(files(env).lock, 'utf8');
          lockMode = statSync(files(env).lock).mode & 0o777;
        }
        return routed(input, init);
      }) as typeof fetch;
      expect((await currentSession(env, Date.now() + 2 * HOUR)).kind).toBe('signed-in');
      const lock = JSON.parse(lockText);
      expect(Object.keys(lock).sort()).toEqual(['pid', 'started_at']);
      expect(lock.pid).toBe(process.pid);
      expect(lockMode).toBe(0o600);
      for (const t of [...fake.issued.access, ...fake.issued.refresh]) expect(lockText).not.toContain(t);
    });
  });
});
