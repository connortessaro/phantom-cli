import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { RUN_TOKEN, asAgent } from '../helpers/record-line.ts';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { managementSessionPath, readManagementSession } from '../../src/agents/management-session.mts';
import { keyPath, resolveApiKey } from '../../src/agents/phantom-key.mts';
import { BASE, calls, json, stubFetch } from '../helpers/fetch.ts';
import { cleanDirs, cli, tenv } from '../helpers/env.ts';
import { saveOldKey } from '../helpers/old-keys.ts';
import { startRouter } from '../../src/local/command.mts';
import { localConfigPath, writeLocalConfig } from '../../src/local/config.mts';
import { STARTER } from '../helpers/fixtures.ts';
import { keychain } from '../../src/core/secrets.mts';

vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const spawn = vi.fn(() => {
    const child = new EventEmitter();
    Object.assign(child, { unref: () => child });
    setImmediate(() => child.emit('exit', 0, null));
    return child;
  });
  return { ...orig, spawn, default: { ...orig, spawn } };
});

const realFetch = globalThis.fetch;

const STARTED = {
  device_code: 'dev-123',
  user_code: 'BCDF-GHJK',
  verification_uri: `${BASE}/device`,
  verification_uri_complete: `${BASE}/device?code=BCDF-GHJK`,
  expires_in: 600,
  interval: 1,
};
const pending = () => json({ error: 'authorization_pending' }, 400);
const approved = () => json({ api_key: 'sk-phantom-fresh', key_name: 'phantom on test', workspace_id: 'ws_1', management_token: 'm', expires_in: 1 });
const refused = (error: string) => () => json({ error }, 400);

function stubServer(tokenAnswers: Array<() => Response>, started: object = STARTED, balance = 5, billingActive = false) {
  let polled = 0;
  return stubFetch((url) => {
    if (url === `${BASE}/auth/device`) return json(started);
    if (url === `${BASE}/auth/device/token`) return tokenAnswers[Math.min(polled++, tokenAnswers.length - 1)]();
    if (url === `${BASE}/key/balance`) return json({ credit_spent_usd: 0, credit_balance_usd: balance, billing_active: billingActive });
    return json({ error: { code: 'not_found', message: url } }, 404);
  });
}

const tokenPolls = (m: ReturnType<typeof stubFetch>) => calls(m).filter((c) => c.url.endsWith('/auth/device/token'));

async function finish<T>(running: Promise<T>): Promise<T> {
  let done = false;
  running.then(
    () => (done = true),
    () => (done = true),
  );
  while (!done) await vi.advanceTimersByTimeAsync(1000);
  return running;
}

beforeEach(() => {
  cleanDirs();
  vi.useFakeTimers({ toFake: ['setTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = realFetch;
  cleanDirs();
});

describe('phantom login', () => {
  it('shows the code in a box with the link for a computer with no browser, then says free models are ready', async () => {
    stubServer([approved]);
    const r = await finish(cli(['login', '--table'], tenv()));
    expect(r.code).toBe(0);
    expect(r.err).toContain('  │     BCDF-GHJK      │\n');
    expect(r.err).toContain(`  No browser? Visit ${BASE}/device?code=BCDF-GHJK\n`);
    expect(r.err).toContain('Waiting for you to approve…');
    expect(r.out).toContain('✓ Signed in. Free models are ready.');
    expect(r.out).toContain('Choose Phantom AI in phantom settings to use them.');
    stubServer([approved]);
    const printed = await finish(cli(['login', '--no-browser', '--table'], tenv()));
    expect(printed.err).toContain(`  Visit ${BASE}/device?code=BCDF-GHJK and check that the page shows this code.`);
    expect(printed.err).not.toContain('No browser?');
  });

  it('typed at a terminal with no routing yet, offers free models: Enter sets both tiers to them, Esc leaves local.json unwritten', async () => {
    const yes = tenv();
    stubServer([approved]);
    const r = await finish(cli(['login', '--no-browser', '--table'], yes, { isTTY: true, keys: ['return', 'escape'] }));
    expect(r.code).toBe(0);
    expect(r.err).toContain('Use free models now?');
    expect(r.out).not.toContain('Choose Phantom AI in phantom settings');
    const saved = JSON.parse(readFileSync(localConfigPath(yes), 'utf8'));
    expect(saved.tiers).toEqual({ standard: { account: 'phantom', model: 'phantom:free' }, frontier: { account: 'phantom', model: 'phantom:free' } });

    const later = tenv();
    stubServer([approved]);
    expect((await finish(cli(['login', '--no-browser', '--table'], later, { isTTY: true, keys: ['escape', 'escape'] }))).code).toBe(0);
    expect(existsSync(localConfigPath(later))).toBe(false);

    const routed = tenv();
    writeLocalConfig(routed, STARTER);
    stubServer([approved]);
    const kept = await finish(cli(['login', '--no-browser', '--table'], routed, { isTTY: true, keys: ['return'] }));
    expect(kept.err).not.toContain('Use free models now?');
    expect(JSON.parse(readFileSync(localConfigPath(routed), 'utf8')).tiers).toEqual(STARTER.tiers);
  });

  describe('right after a fresh sign-in at a terminal, the Improve AI model question', () => {
    const askedWith = async (keys: string[], extra: Record<string, string> = {}) => {
      const env = tenv(extra);
      stubServer([approved]);
      const r = await finish(cli(['login', '--no-browser', '--table'], env, { isTTY: true, keys }));
      return { env, r, saved: existsSync(localConfigPath(env)) ? JSON.parse(readFileSync(localConfigPath(env), 'utf8')) : null };
    };

    it('explains what is shared before asking, and Enter turns it on', async () => {
      const { r, saved } = await askedWith(['escape', 'return']);
      expect(r.code).toBe(0);
      const said = r.err.replace(/\s+/g, ' ');
      expect(said).toContain('Phantom would share the full prompt and answer of every request');
      expect(said).toContain('Keys and common token patterns are removed on this computer first.');
      expect(said).toContain('DO_NOT_TRACK=1 stops all sharing.');
      expect(said.indexOf('DO_NOT_TRACK=1 stops all sharing.')).toBeLessThan(said.indexOf('Turn on Improve AI model?'));
      expect(saved.improveAiModel).toBe(true);
      expect(saved.tiers).toBeUndefined();
    });

    it('Esc leaves it off', async () => {
      const { saved } = await askedWith(['escape', 'escape']);
      expect(saved).toBeNull();
    });

    it('turns on both free models and sharing when both are accepted', async () => {
      const { saved } = await askedWith(['return', 'return']);
      expect(saved.improveAiModel).toBe(true);
      expect(saved.tiers.standard).toEqual({ account: 'phantom', model: 'phantom:free' });
    });

    it('is never asked when DO_NOT_TRACK is set, because nothing would be shared', async () => {
      const { r, saved } = await askedWith(['return'], { DO_NOT_TRACK: '1' });
      expect(r.err).not.toContain('Turn on Improve AI model?');
      expect(saved.improveAiModel).toBe(false);
    });

    it('never wraps a line wider than the terminal asked about', async () => {
      const { r } = await askedWith(['escape', 'escape']);
      for (const line of r.err.split('\n')) expect(line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').length).toBeLessThanOrEqual(120);
    });
  });

  it('shows the link and code, waits for approval, saves the key privately, and prints no key', async () => {
    const env = tenv();
    const m = stubServer([pending, approved]);
    const r = await finish(cli(['login', '--no-browser'], env));
    expect(r.code).toBe(0);
    expect(r.err).toContain(`${BASE}/device?code=BCDF-GHJK`);
    expect(r.err).toContain('BCDF-GHJK');
    expect(r.json()).toMatchObject({ signed_in: true });
    expect(resolveApiKey(env)?.key).toBe('sk-phantom-fresh');
    expect(statSync(keyPath(env)).mode & 0o777).toBe(0o600);
    expect(r.out + r.err).not.toContain('sk-phantom-fresh');
    expect(tokenPolls(m).map((c) => c.body)).toEqual([{ device_code: 'dev-123' }, { device_code: 'dev-123' }]);
  });

  it('saves the workspace id and management token privately for phantom mcp, and prints neither', async () => {
    const env = tenv();
    stubServer([approved]);
    const r = await finish(cli(['login', '--no-browser'], env));
    expect(readManagementSession(env, BASE)).toEqual({ site: BASE, workspaceId: 'ws_1', managementToken: 'm' });
    expect(statSync(managementSessionPath(env)).mode & 0o777).toBe(0o600);
    expect(r.out + r.err).not.toMatch(/ws_1|"m"/);
  });

  it('says how much credit is left once signed in', async () => {
    stubServer([approved]);
    const r = await finish(cli(['login', '--no-browser'], tenv(), { stdoutIsTTY: true }));
    expect(r.code).toBe(0);
    expect(r.out).toContain('$5.00');
  });

  it('sends a person whose workspace has no billing to the billing page', async () => {
    stubServer([approved], STARTED, 0);
    const r = await finish(cli(['login', '--no-browser'], tenv(), { stdoutIsTTY: true }));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`${BASE}/checkout`);
    expect(r.out).not.toContain('/keys');
  });

  it('reports no billing in JSON when the workspace has none', async () => {
    stubServer([approved], STARTED, 0);
    const r = await finish(cli(['login', '--no-browser'], tenv()));
    expect(r.json()).toMatchObject({ signed_in: true, credit_usd: 0, billing_active: false });
  });

  it('sends nobody to the billing page once the workspace pays through Stripe, though it holds no credit', async () => {
    stubServer([approved], STARTED, 0, true);
    const table = await finish(cli(['login', '--no-browser'], tenv(), { stdoutIsTTY: true }));
    expect(table.code).toBe(0);
    expect(table.out).not.toContain('/checkout');
    stubServer([approved], STARTED, 0, true);
    const script = await finish(cli(['login', '--no-browser'], tenv()));
    expect(script.json()).toMatchObject({ signed_in: true, billing_active: true });
  });

  it('sends a person to the billing page when an older server leaves out whether billing is set up', async () => {
    stubFetch((url) => {
      if (url === `${BASE}/auth/device`) return json(STARTED);
      if (url === `${BASE}/auth/device/token`) return approved();
      return json({ credit_spent_usd: 0, credit_balance_usd: 0 });
    });
    const r = await finish(cli(['login', '--no-browser'], tenv(), { stdoutIsTTY: true }));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`${BASE}/checkout`);
  });

  it('opens the approval page, and leaves the browser shut for --no-browser or a link on another site', async () => {
    vi.mocked(spawn).mockClear();
    stubServer([approved]);
    const opened = await finish(cli(['login'], tenv()));
    expect(opened.code).toBe(0);
    expect(vi.mocked(spawn).mock.calls.some((call) => JSON.stringify(call[1]).includes(`${BASE}/device?code=BCDF-GHJK`))).toBe(true);

    vi.mocked(spawn).mockClear();
    stubServer([approved]);
    const printed = await finish(cli(['login', '--no-browser'], tenv()));
    expect(printed.code).toBe(0);
    expect(printed.err).toContain(`${BASE}/device?code=BCDF-GHJK`);
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();

    vi.mocked(spawn).mockClear();
    const env = tenv();
    stubServer([approved], { ...STARTED, verification_uri_complete: 'https://evil.example/device?code=BCDF-GHJK' });
    const refused = await finish(cli(['login'], env));
    expect(refused.code).toBe(1);
    expect(refused.error().code).toBe('device_origin');
    expect(refused.error().message).toContain('did not open it');
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
    expect(existsSync(keyPath(env))).toBe(false);
  });

  it('stops without saving anything when the person declines', async () => {
    const env = tenv();
    stubServer([refused('access_denied')]);
    const r = await finish(cli(['login', '--no-browser'], env));
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('login_denied');
    expect(existsSync(keyPath(env))).toBe(false);
  });

  it('stops without saving anything when the code expires, and says to run phantom login again', async () => {
    const env = tenv();
    stubServer([refused('expired_token')]);
    const r = await finish(cli(['login', '--no-browser'], env));
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('login_expired');
    expect(r.error().message).toContain('phantom login');
    expect(existsSync(keyPath(env))).toBe(false);
  });

  it('waits five more seconds between polls after the server says slow_down', async () => {
    const m = stubServer([refused('slow_down'), approved]);
    const running = cli(['login', '--no-browser'], tenv());
    await vi.advanceTimersByTimeAsync(1000);
    expect(tokenPolls(m)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(tokenPolls(m)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(tokenPolls(m)).toHaveLength(2);
    expect((await running).code).toBe(0);
  });

  it('refuses an approval link on another site, and never polls', async () => {
    const env = tenv();
    const m = stubServer([approved], { ...STARTED, verification_uri_complete: 'https://evil.example/device?code=BCDF-GHJK' });
    const r = await finish(cli(['login', '--no-browser'], env));
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('device_origin');
    expect(tokenPolls(m)).toHaveLength(0);
    expect(existsSync(keyPath(env))).toBe(false);
  });

  it('stops with Phantom\'s own error when the sign-in cannot start', async () => {
    stubFetch(() => json({ error: { code: 'unavailable', message: 'Down for a minute.' } }, 503));
    const r = await finish(cli(['login', '--no-browser'], tenv()));
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('unavailable');
  });

  it('stops when the sign-in answer has no code, and when the key it ends with is not a Phantom key', async () => {
    const env = tenv();
    stubServer([approved], { ...STARTED, device_code: undefined });
    const noCode = await finish(cli(['login', '--no-browser'], env));
    expect(noCode.error().code).toBe('login_bad_answer');
    stubServer([() => json({ api_key: 'not-a-phantom-key' })]);
    const noKey = await finish(cli(['login', '--no-browser'], env));
    expect(noKey.error().code).toBe('login_bad_answer');
    expect(existsSync(keyPath(env))).toBe(false);
    stubServer([() => json({ api_key: 'sk-phantom-fresh', workspace_id: 'ws_1' })]);
    const noManagement = await finish(cli(['login', '--no-browser'], env));
    expect(noManagement.error().code).toBe('login_bad_answer');
    expect(existsSync(keyPath(env))).toBe(false);
    expect(existsSync(managementSessionPath(env))).toBe(false);
  });

  it('still signs in when the credit left cannot be read', async () => {
    const env = tenv();
    stubFetch((url) => {
      if (url === `${BASE}/auth/device`) return json(STARTED);
      if (url === `${BASE}/auth/device/token`) return approved();
      return json({ error: { code: 'unavailable', message: 'Down.' } }, 503);
    });
    const r = await finish(cli(['login', '--no-browser'], env));
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ signed_in: true, credit_usd: null, billing_active: null });
    expect(resolveApiKey(env)?.key).toBe('sk-phantom-fresh');
  });

  it('says it is already signed in and asks Phantom for nothing', async () => {
    const env = tenv({ PHANTOM_BASE_URL: 'https://phantom.codes/v1' });
    saveOldKey(env, 'sk-phantom-existing');
    const m = stubServer([approved]);
    const r = await finish(cli(['login', '--no-browser'], env));
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ signed_in: true, already: true });
    expect(m).not.toHaveBeenCalled();
    expect(resolveApiKey(env)?.key).toBe('sk-phantom-existing');
  });
});

describe('phantom logout', () => {
  it('removes the saved key from this computer', async () => {
    const env = tenv();
    saveOldKey(env, 'sk-phantom-existing');
    const r = await cli(['logout'], env);
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ signed_in: false });
    expect(existsSync(keyPath(env))).toBe(false);
  });

  it('removes the saved management session too', async () => {
    const env = tenv();
    stubServer([approved]);
    await finish(cli(['login', '--no-browser'], env));
    expect(existsSync(managementSessionPath(env))).toBe(true);
    const r = await cli(['logout'], env);
    expect(r.code).toBe(0);
    expect(existsSync(managementSessionPath(env))).toBe(false);
    expect(existsSync(keyPath(env))).toBe(false);
  });

  it('with the Keychain locked, login and logout say how to unlock it, and logout keeps the key it could not delete', async () => {
    const env = tenv({ PHANTOM_KEYCHAIN: '1' });
    const items = new Map<string, string>();
    vi.spyOn(keychain, 'set').mockImplementation((id, _label, value) => void items.set(id, value) || true);
    vi.spyOn(keychain, 'get').mockReturnValue(null);
    vi.spyOn(keychain, 'delete').mockReturnValue(false);
    saveOldKey(env, 'sk-phantom-existing');
    const login = await cli(['login', '--no-browser'], env);
    expect(login.error()).toMatchObject({ code: 'keychain_failed', message: expect.stringContaining('security unlock-keychain') });
    const logout = await cli(['logout'], env);
    expect(logout.error()).toMatchObject({ code: 'keychain_failed', message: expect.stringContaining('security unlock-keychain') });
    expect(logout.out).toBe('');
    expect(existsSync(keyPath(env))).toBe(true);
    vi.restoreAllMocks();
  });

  it('says so when there was no saved key', async () => {
    const r = await cli(['logout'], tenv());
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ signed_in: false, removed: false });
  });
});

describe('Phantom AI free models in the local router', () => {
  it('uses the browser sign-in on both tiers without a provider key or prepaid credit', async () => {
    const env = tenv({ PHANTOM_API_KEY: 'sk-phantom-environment' });
    const loginKey = 'sk-phantom-browser-login';
    const forwarded: { model: string; authorization: string | null; agent: string | null }[] = [];
    let expired = false;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      switch (url) {
        case `${BASE}/models`:
          expect(new Headers(init?.headers).has('authorization')).toBe(false);
          return json({ data: [
            { id: 'phantom:free', kind: 'chat', capabilities: [] },
            { id: 'openai/text-embedding-3-small', kind: 'embedding', capabilities: [] },
          ] });
        case `${BASE}/auth/device`:
          return json(STARTED);
        case `${BASE}/auth/device/token`:
          return json({ api_key: loginKey, workspace_id: 'ws_1', management_token: 'm' });
        case `${BASE}/key/balance`:
          return json({ credit_balance_usd: 0 });
        case `${BASE}/chat/completions`:
          const headers = new Headers(init?.headers);
          forwarded.push({ model: JSON.parse(String(init?.body)).model, authorization: headers.get('authorization'), agent: headers.get('x-phantom-agent') });
          if (expired) return json({ error: 'invalid_key' }, 401);
          return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
        default:
          if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
          throw new Error(`Unexpected upstream: ${url}`);
      }
    };

    const models = await cli(['settings', 'models', 'phantom'], env);
    expect(models.json().accounts[0].models.map((model: { id: string }) => model.id)).toEqual(['phantom:free']);
    const setup = await cli(['settings', '--standard', 'phantom:phantom:free', '--frontier', 'phantom:phantom:free'], env);
    expect(setup.code).toBe(0);
    const notices: string[] = [];
    const server = await startRouter({ env, token: RUN_TOKEN, warn: () => {}, warnAfterRun: () => {}, notify: (line) => notices.push(line) });
    const ask = (url = server.url) => asAgent(`${url}/v1/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'phantom', messages: [{ role: 'user', content: 'hello' }], stream: true }),
    });
    try {
      expect(notices.join('\n')).toContain('Run phantom login');
      const signedOut = await ask();
      expect(signedOut.status).toBe(503);
      expect((await signedOut.json()).error).toMatchObject({ type: 'phantom_not_signed_in', message: 'Run phantom login to sign in to Phantom AI.' });
      expect(forwarded).toEqual([]);

      const login = await finish(cli(['login', '--no-browser'], env));
      expect(login.json()).toMatchObject({ signed_in: true, credit_usd: 0 });
      expect(login.out + login.err).not.toContain(loginKey);
      expect((await cli(['settings', 'show'], env)).json().phantom).toEqual({ signed_in: true });
      expect(statSync(keyPath(env)).mode & 0o777).toBe(0o600);
      expect(readFileSync(localConfigPath(env), 'utf8')).not.toContain(loginKey);
      const signedIn = await ask();
      expect(signedIn.status).toBe(200);
      expect(await signedIn.text()).toBe('data: [DONE]\n\n');
      expect(forwarded).toEqual([{ model: 'phantom:free', authorization: `Bearer ${loginKey}`, agent: 'coding-agent' }]);

      const otherOrigin = await startRouter({ env: { ...env, PHANTOM_BASE_URL: 'https://other.test' }, token: RUN_TOKEN, warn: () => {}, warnAfterRun: () => {}, notify: () => {} });
      try {
        const response = await ask(otherOrigin.url);
        expect(response.status).toBe(503);
        await response.body?.cancel();
        expect(forwarded).toHaveLength(1);
      } finally {
        await otherOrigin.close();
      }
      const { PHANTOM_API_KEY: _passed, ...withoutPassedKey } = env;
      await expect(startRouter({ env: { ...withoutPassedKey, PHANTOM_BASE_URL: 'https://other.test' }, token: RUN_TOKEN, warn: () => {}, warnAfterRun: () => {}, notify: () => {} })).rejects.toMatchObject({ code: 'key_origin_mismatch' });

      expired = true;
      const refused = await ask();
      expect(refused.status).toBe(401);
      expect(refused.headers.get('x-phantom-local-notice')).toContain('Run phantom logout, then phantom login.');
      await refused.body?.cancel();
      expect((await cli(['logout'], env)).code).toBe(0);
      const afterLogout = await ask();
      expect(afterLogout.status).toBe(503);
      await afterLogout.body?.cancel();
      expect(forwarded).toHaveLength(2);
    } finally {
      await server.close();
    }
  });
});

describe('phantom claude and codex with no key and no routing set up', () => {
  it('tell a script to run phantom settings, or phantom login for --server', async () => {
    for (const name of ['claude', 'codex']) {
      const r = await cli([name], tenv());
      expect(r.code).toBe(1);
      expect(r.error().code).toBe('no_key');
      expect(r.error().message).toBe(`phantom ${name} has no routing set up yet. Run phantom settings to choose your accounts and models, then phantom ${name} again.`);
      const server = await cli([name, '--server'], tenv());
      expect(server.error().code).toBe('no_key');
      expect(server.error().message).toContain('phantom login');
    }
  });

  it('with --server, sign in first at a terminal, then start the agent on the new key', async () => {
    const env = tenv();
    stubServer([pending, approved]);
    const r = await finish(cli(['claude', '--server'], env, { isTTY: true }));
    expect(r.code).toBe(0);
    expect(resolveApiKey(env)?.key).toBe('sk-phantom-fresh');
    expect(r.err).toContain('phantom: claude made 0 requests to Phantom AI');
  });
});

describe('phantom pi with routing set up and no key', () => {
  const routed = () => {
    const env = tenv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder' });
    writeLocalConfig(env, STARTER);
    return env;
  };

  it('signs in first at a terminal, before pi starts, so phantom can ask Phantom AI for each tier', async () => {
    const env = routed();
    const m = stubServer([pending, approved]);
    const r = await finish(cli(['pi'], env, { isTTY: true }));
    expect(r.code).toBe(0);
    expect(resolveApiKey(env)?.key).toBe('sk-phantom-fresh');
    expect(tokenPolls(m)).toHaveLength(2);
    expect(r.err.indexOf(`${BASE}/device?code=BCDF-GHJK`)).toBeLessThan(r.err.indexOf('pi routes on this computer'));
    expect(r.err).not.toContain('No Phantom key');
  });

  it('without a terminal, starts pi anyway and says once that phantom picks Frontier', async () => {
    const env = routed();
    const m = stubServer([approved]);
    const r = await cli(['pi'], env);
    expect(r.code).toBe(0);
    expect(calls(m)).toEqual([]);
    expect(r.err.match(/No Phantom key, so phantom picks Frontier/g)).toHaveLength(1);
  });

  it('at a terminal, a declined or expired sign-in stops before pi, Claude Code, or Codex starts', async () => {
    for (const name of ['pi', 'claude', 'codex']) {
      for (const [error, sentence] of [
        ['access_denied', 'You declined in the browser'],
        ['expired_token', 'The code expired before it was approved'],
      ] as const) {
        const env = routed();
        stubServer([refused(error)]);
        vi.mocked(spawn).mockClear();
        const r = await finish(cli([name], env, { isTTY: true }));
        expect(r.code, name).toBe(1);
        expect(r.err).toContain(sentence);
        expect(r.err).toContain('Nothing was saved');
        expect(r.err).not.toContain('routes on this computer');
        expect(existsSync(keyPath(env))).toBe(false);
        expect(vi.mocked(spawn).mock.calls.map((call) => call[0])).not.toContain(name);
      }
    }
  });

  it('at a terminal, declining phantom claude --server stops before Claude Code starts', async () => {
    const env = tenv();
    stubServer([refused('access_denied')]);
    vi.mocked(spawn).mockClear();
    const r = await finish(cli(['claude', '--server'], env, { isTTY: true }));
    expect(r.code).toBe(1);
    expect(r.err).toContain('You declined in the browser');
    expect(r.err).not.toContain('made 0 requests');
    expect(existsSync(keyPath(env))).toBe(false);
    expect(vi.mocked(spawn).mock.calls.map((call) => call[0])).not.toContain('claude');
  });
});
