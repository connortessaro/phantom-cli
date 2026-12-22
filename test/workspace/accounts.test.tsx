import { describe, it, expect, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { writeSecret } from '../../src/core/secrets.mts';
import { readSettings } from '../../src/cli/accounts.mts';
import { savedKeyPath } from '../../src/local/keys.mts';
import { accountDetail, fromCell, stateCell, usedForCell } from '../../src/workspace/accounts.tsx';
import { Workspace } from '../../src/workspace/workspace.tsx';
import { cleanDirs, tenv } from '../helpers/env.ts';
import { INSTALLED, PLANS, plansEnv } from './helpers.ts';

afterEach(cleanDirs);

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const KEYS = { up: '\u001B[A', down: '\u001B[B', right: '\u001B[C', tab: '\t', enter: '\r' } as const;

async function drawn(env: Record<string, string | undefined>, keys: (keyof typeof KEYS | string)[], columns = 80) {
  const app = render(<Workspace env={env} runCommand={async () => 0} installed={INSTALLED} onEnd={() => {}} />);
  if (columns !== 80) {
    Object.defineProperty(app.stdout, 'columns', { value: columns, configurable: true });
    Object.defineProperty(app.stdout, 'rows', { value: 24, configurable: true });
    app.stdout.emit('resize');
  }
  for (const key of keys) {
    await settle();
    app.stdin.write(key in KEYS ? KEYS[key as keyof typeof KEYS] : key);
  }
  await settle();
  return app.lastFrame() ?? '';
}

const account = (env: Record<string, string | undefined>, name: string) => readSettings(env).providers.find((p) => p.name === name)!;

describe('where a key comes from', () => {
  it('names the variable-backed source only while the key is really there, and nothing when it is missing', () => {
    const withKey = account(plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder' }), 'gateway');
    expect(fromCell(withKey, false)).toBe('env var');
    const withoutKey = account(plansEnv({ AI_GATEWAY_API_KEY: '' }), 'gateway');
    expect(withoutKey.state.ready).toBe(false);
    expect(fromCell(withoutKey, false)).toBe('');
  });
});

describe('accounts found in the shell', () => {
  it('lists an offered account whose provider variable is set, read from that variable and sent only to its host', () => {
    const anthropic = account(tenv({ ANTHROPIC_API_KEY: 'planted-anthropic-placeholder' }), 'anthropic');
    expect(anthropic).toMatchObject({ inFile: false, state: { ready: true, kind: 'key-found' }, source: { from: 'env', name: 'ANTHROPIC_API_KEY' }, host: 'https://api.anthropic.com' });
    expect(JSON.stringify(anthropic)).not.toContain('planted-anthropic-placeholder');
  });

  it('lists nothing extra when no offered variable is set, or when an account in local.json already reads it', () => {
    expect(readSettings(tenv()).providers.map((p) => p.name)).toEqual(['chatgpt', 'zai', 'gateway']);
    const reading = plansEnv({ ANTHROPIC_API_KEY: 'planted' }, { ...PLANS, accounts: { ...PLANS.accounts, work: { provider: 'anthropic', signIn: { from: 'env', name: 'ANTHROPIC_API_KEY' }, host: null } } });
    expect(readSettings(reading).providers.some((p) => p.name === 'anthropic')).toBe(false);
  });
});

describe('the Providers split pane and stacked fallback', () => {
  it('says a key from a variable comes from that variable and how to stop using it, with no Remove', async () => {
    const env = tenv({ NO_COLOR: '1', ANTHROPIC_API_KEY: 'planted-anthropic-placeholder' });
    expect(accountDetail(account(env, 'anthropic'), true)).toEqual(['Key from ANTHROPIC_API_KEY, sent only to api.anthropic.com.', 'Unset ANTHROPIC_API_KEY in your shell to stop using it.']);
    const frame = await drawn(env, ['tab', 'tab', 'down', 'down', 'down']);
    expect(frame).toContain('[ Save key (c) ]');
    expect(frame).toContain('[ Keychain (k) ]');
    expect(frame).not.toContain('Remove (x)');
    expect(frame).not.toContain('planted-anthropic-placeholder');
  });

  it('names where a saved key lives, the Keychain or a file, and offers Remove', async () => {
    const env = plansEnv({}, { ...PLANS, accounts: { ...PLANS.accounts, gateway: { provider: 'vercel', signIn: { from: 'saved' }, host: 'https://ai-gateway.vercel.sh' } } });
    writeSecret(env, savedKeyPath(env, 'gateway'), 'planted-saved-gateway-placeholder');
    const gateway = account(env, 'gateway');
    expect(accountDetail(gateway, true)).toEqual(['Key saved in the macOS Keychain, sent only to ai-gateway.vercel.sh.']);
    expect(accountDetail(gateway, false)).toEqual(['Key saved in a file only you can read, sent only to ai-gateway.vercel.sh.']);
    expect([fromCell(gateway, true), fromCell(gateway, false)]).toEqual(['Keychain', 'file']);
    expect(await drawn(env, ['tab', 'tab', 'down', 'down'])).toContain('Remove (x)');
  });

  it('marks a missing key yellow only when a tier uses the account, and says what each account is used for', () => {
    const env = plansEnv({}, { ...PLANS, accounts: { ...PLANS.accounts, spare: { provider: 'vercel', signIn: null, host: null } } });
    const gateway = account(env, 'gateway');
    const spare = account(env, 'spare');
    expect(stateCell(gateway)).toBe('! no key found');
    expect(stateCell(spare)).toBe('– no key yet');
    expect(stateCell(account(env, 'chatgpt'))).toBe('– not signed in');
    expect(usedForCell(account(env, 'zai'))).toBe('Standard');
    expect(usedForCell(spare)).toBe('');
  });

  it('draws two-pane split at >=76 columns and stacked table below 76 columns under the 4 tabs', async () => {
    const split = await drawn(plansEnv(), ['tab', 'tab'], 80);
    expect(split).toContain('PROVIDERS');
    expect(split).toContain('│');
    expect(split).toContain('+ Add provider (a)');
    expect(split).toContain(' HOME ');
    expect(split).toContain(' PROVIDERS ');
    expect(split).toContain(' SETTINGS ');
    expect(split).toContain(' SESSIONS ');
    expect(split).not.toMatch(/Accounts|Home/);

    const narrow = await drawn(plansEnv(), ['tab', 'tab'], 70);
    expect(narrow).toMatch(/ACCOUNT +STATE +FROM +USED FOR +REQS 24H/);
    expect(narrow).toContain('[ + Add provider ]');
  });
});
