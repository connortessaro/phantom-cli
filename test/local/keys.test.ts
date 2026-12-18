import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RUN_TOKEN, asAgent } from '../helpers/record-line.ts';
import path from 'node:path';
import { Readable } from 'node:stream';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';

const { security } = vi.hoisted(() => ({ security: { calls: [] as string[][], items: new Map<string, string>(), hitStatus: 0 } }));
vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  const spawnSync = ((cmd: string, args: string[], opts: unknown) => {
    if (cmd !== '/usr/bin/security') return orig.spawnSync(cmd, args, opts as never);
    security.calls.push(args);
    const at = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
    if (args[0] !== 'find-generic-password' || args.at(-1) !== '-w') return { status: 1, stdout: '', stderr: '' };
    const service = at('-s');
    const account = at('-a');
    const hit = [...security.items].find(([where]) => {
      const [s, a] = where.split('/');
      return s === service && (account === undefined || a === account);
    });
    // 44 is what security answers when the item isn't there.
    return hit ? { status: security.hitStatus, stdout: hit[1] + '\n', stderr: '' } : { status: 44, stdout: '', stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n' };
  }) as unknown as typeof orig.spawnSync;
  return { ...orig, spawnSync, default: { ...orig, spawnSync } };
});

import type { CliError } from '../../src/core/errors.mts';
import { startRouter } from '../../src/local/command.mts';
import { keyRowText, noKeyText } from '../../src/local/keys.mts';
import { shown } from '../../src/local/redact.mts';
import { keychain } from '../../src/core/secrets.mts';
import { localConfigPath, tiersSaved, writeLocalConfig } from '../../src/local/config.mts';
import { readSettings } from '../../src/cli/accounts.mts';
import { requestLogPaths } from '../../src/local/request-log.mts';
import { stateDir } from '../../src/core/state.mts';
import { tenv, tmp, cli, cleanDirs, withStdin, type Env } from '../helpers/env.ts';
import { GATEWAY_LIST } from '../helpers/gateway-models.ts';
import { STARTER, STARTER_FILE } from '../helpers/fixtures.ts';
import { PROVIDER_GROUPS, saveCatalog } from '../helpers/catalog.ts';
import { BASE } from '../helpers/fetch.ts';

const GATEWAY_KEY = 'planted-gateway-placeholder-saved';
const ZAI_KEY = 'planted-zai-placeholder-keychain';
const realFetch = globalThis.fetch;
const realPlatform = process.platform;

let saved: Map<string, string>;

beforeEach(() => {
  saved = new Map();
  vi.spyOn(keychain, 'get').mockImplementation((id) => saved.get(id) ?? null);
  vi.spyOn(keychain, 'set').mockImplementation((id, _label, value) => {
    saved.set(id, value);
    return true;
  });
  vi.spyOn(keychain, 'delete').mockImplementation((id) => saved.delete(id) || true);
  security.calls = [];
  security.items = new Map([['strix-llm-api-key/tessaro', ZAI_KEY]]);
  security.hitStatus = 0;
  onPlatform('darwin');
});

afterEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = realFetch;
  onPlatform(realPlatform);
  cleanDirs();
});

function onPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

const kenv = (extra: Env = {}) => tenv({ PHANTOM_KEYCHAIN: '1', ...extra });
const config = (env: Env) => JSON.parse(readFileSync(localConfigPath(env), 'utf8'));
const savedKeyFile = (env: Env, account: string) => path.join(stateDir(env), 'local', 'keys', account);
const mode = (file: string) => statSync(file).mode & 0o777;
const stateText = (env: Env) =>
  (readdirSync(stateDir(env), { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
    .filter((d) => d.isFile())
    .map((d) => readFileSync(path.join(d.parentPath, d.name), 'utf8'))
    .join('\n');

const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

const OPENAI_PASTED = 'sk-proj-planted0placeholder0openai9';

describe('shown: a typed name, safe to print', () => {
  it('cuts a pasted key to its first characters', () => {
    expect(shown('vck_live_4f9a0c1b2d3e4f5a6b7c8d9e')).toBe('vck_****');
    expect(shown('a8f3c2d1e0b94f5a6b7c.Zq7Xy0d1')).toBe('a8f3****');
    expect(shown(OPENAI_PASTED)).toBe('sk-p****');
    expect(shown(`account ${OPENAI_PASTED}`)).toBe('account sk-p****');
    expect(shown('sk-phantom-abc123')).toBe('sk-phantom-****');
    expect(shown('sk-ant-api03-x')).toBe('sk-ant-****');
    expect(shown('acct-Zq7Xy0d1a8f3k2-prod-key')).toBe('acct****');
  });

  it('masks a key pasted as an account name in the key line and the no-key sentence', () => {
    const named = 'Zx9planted0account0name0key0';
    const zai = { provider: 'zai-coding-plan', signIn: { from: 'env', name: 'ZAI_API_KEY' }, host: null } as const;
    const line = keyRowText({ account: named, kind: 'zai-coding-plan', label: 'Z.AI Coding Plan', source: zai.signIn, host: null, found: true });
    expect(line).toMatch(/^Zx9p\*\*\*\* /);
    expect(line).not.toContain(named);
    expect(noKeyText(named, zai, { found: false, missing: 'env-unset' })).not.toContain(named);
  });

  it('leaves names and model ids as they are', () => {
    for (const name of ['zai', 'zai-api-key', 'strix-llm-api-key', 'abcdefghijklmnopqrstuvwxyzabcdef', 'gpt-6.1-sol']) expect(shown(name)).toBe(name);
    for (const model of [...GATEWAY_LIST.data.map((m) => m.id), STARTER.tiers.standard.model, 'google/gemini-3.1-flash-lite-preview']) expect(shown(model)).toBe(model);
  });
});

describe('phantom settings key set', () => {
  it('reads the key from stdin, saves it in the Keychain behind a pointer file (600, folders 700), and points local.json at it', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    const r = await withStdin(`${GATEWAY_KEY}\n`, () => cli(['settings', 'key', 'set', 'gateway', '--stdin', '--json'], env));
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({ account: 'gateway', kind: 'vercel', label: 'Vercel AI Gateway', source: { from: 'saved' }, host: 'https://ai-gateway.vercel.sh', found: true });
    expect(config(env).accounts.gateway).toEqual({ kind: 'vercel', key: { from: 'saved' }, host: 'https://ai-gateway.vercel.sh' });

    const file = savedKeyFile(env, 'gateway');
    expect(readFileSync(file, 'utf8')).toMatch(/^pai-keychain:[0-9a-f]+\n$/);
    expect([...saved.values()]).toEqual([GATEWAY_KEY]);
    expect(mode(file)).toBe(0o600);
    expect(mode(path.dirname(file))).toBe(0o700);
    expect(mode(path.join(stateDir(env), 'local'))).toBe(0o700);
    expect(mode(localConfigPath(env))).toBe(0o600);
    expect(r.out + r.err + stateText(env)).not.toContain(GATEWAY_KEY);
  });

  it('keeps a change another terminal saved while the key was being typed', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    const elsewhere = { ...STARTER, log: false, tiers: { ...STARTER.tiers, frontier: { account: 'gateway', model: 'anthropic/claude-sonnet-5.5-batch' } } };
    const stdin = Readable.from(
      (async function* () {
        writeLocalConfig(env, elsewhere);
        yield Buffer.from(GATEWAY_KEY);
      })(),
    );
    const orig = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
    try {
      expect((await cli(['settings', 'key', 'set', 'gateway', '--stdin'], env)).code).toBe(0);
    } finally {
      Object.defineProperty(process, 'stdin', orig);
    }
    expect(config(env)).toEqual({ ...elsewhere, accounts: { gateway: { kind: 'vercel', key: { from: 'saved' }, host: 'https://ai-gateway.vercel.sh' } } });
  });

  it('a local.json another terminal saves while the key is being stored keeps that change, and the new key is taken back out', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    const elsewhere = JSON.stringify({ ...STARTER_FILE, log: false });
    vi.mocked(keychain.set).mockImplementation((id, _label, value) => {
      writeFileSync(localConfigPath(env), elsewhere);
      saved.set(id, value);
      return true;
    });
    const r = await withStdin(GATEWAY_KEY, () => cli(['settings', 'key', 'set', 'gateway', '--stdin'], env));
    expect(r.code).toBe(1);
    expect(r.error()).toMatchObject({ code: 'local_config_changed' });
    expect(readFileSync(localConfigPath(env), 'utf8')).toBe(elsewhere);
    expect(saved.size).toBe(0);
    expect(existsSync(savedKeyFile(env, 'gateway'))).toBe(false);
  });

  it('without the Keychain, the file holds the key, still mode 600', async () => {
    const env = tenv({ PHANTOM_KEYCHAIN: '0' });
    await withStdin(GATEWAY_KEY, () => cli(['settings', 'key', 'set', 'gateway', '--stdin'], env));
    expect(readFileSync(savedKeyFile(env, 'gateway'), 'utf8')).toBe(GATEWAY_KEY);
    expect(mode(savedKeyFile(env, 'gateway'))).toBe(0o600);
    expect(saved.size).toBe(0);
  });

  it('asks with hidden typing at a terminal: the key never reaches the screen', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    const r = await cli(['settings', 'key', 'set', 'gateway', '--table'], env, { isTTY: true, keys: ['return', 'x', 'backspace', 'left', GATEWAY_KEY, 'return'] });
    expect(r.code).toBe(0);
    expect(plain(r.err)).toMatch(/Paste the Vercel AI Gateway key/);
    expect(plain(r.err)).toMatch(/nothing typed yet/);
    expect(plain(r.out)).toMatch(/Saved the key for gateway/);
    expect([...saved.values()]).toEqual([GATEWAY_KEY]);
    expect(r.out + r.err).not.toContain(GATEWAY_KEY);

    const esc = await cli(['settings', 'key', 'set', 'zai'], env, { isTTY: true, keys: ['abc', 'escape'] });
    expect(esc.code).toBe(1);
    expect(plain(esc.err)).toMatch(/Nothing was saved/);
    expect(saved.size).toBe(1);
  });

  it('adds Z.ai under its usual name when local.json lacks it, and starts local.json when there is none', async () => {
    const env = kenv();
    const r = await withStdin(ZAI_KEY, () => cli(['settings', 'key', 'set', 'zai', '--stdin'], env));
    expect(r.code).toBe(0);
    expect(config(env).accounts).toEqual({ zai: { kind: 'zai-coding-plan', key: { from: 'saved' }, host: 'https://api.z.ai' } });
    expect(config(env).tiers).toBeUndefined();
  });

  it('a key saved before any tiers leaves routing unset, so phantom pi says to choose tiers instead of asking for a Gateway key', async () => {
    const env = kenv();
    expect((await withStdin(ZAI_KEY, () => cli(['settings', 'key', 'set', 'zai', '--stdin'], env))).code).toBe(0);
    expect(tiersSaved(env)).toBe(false);
    expect(readSettings(env).config).toBeNull();
    const router = await refusal(env);
    expect(router).toMatchObject({ code: 'local_tiers_missing', message: expect.stringContaining('Run phantom settings to choose a model for Standard and Frontier') });
    expect(router?.message).not.toMatch(/gateway/i);
    const pi = await cli(['pi'], env);
    expect(pi.error()).toEqual({ code: 'no_key', message: 'phantom pi has no routing set up yet. Run phantom settings to choose your accounts and models, then phantom pi again.' });
    const show = await cli(['settings', 'show', '--json'], env);
    expect(show.json()).toMatchObject({ tiers: null, keys: [expect.objectContaining({ account: 'zai' })] });
  });

  it('refuses an empty key, a key of more than one line, a key on the command line, and no terminal without --stdin, never repeating the key', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    const before = readFileSync(localConfigPath(env), 'utf8');

    const empty = await withStdin('  \n', () => cli(['settings', 'key', 'set', 'gateway', '--stdin'], env));
    expect(empty.code).toBe(1);
    expect(empty.error()).toMatchObject({ code: 'local_key_empty' });

    const twoLines = await withStdin(`${GATEWAY_KEY}\nsecond`, () => cli(['settings', 'key', 'set', 'gateway', '--stdin'], env));
    expect(twoLines.error().message).toMatch(/one line/);
    expect(twoLines.err).not.toContain(GATEWAY_KEY);

    const inline = await cli(['settings', 'key', 'set', 'gateway', GATEWAY_KEY], env);
    expect(inline.code).toBe(1);
    expect(inline.error().message).toMatch(/shell history/);
    expect(inline.err).not.toContain(GATEWAY_KEY);

    const noTerminal = await cli(['settings', 'key', 'set', 'gateway'], env);
    expect(noTerminal.error().message).toMatch(/--stdin/);

    expect((await cli(['settings', 'key', 'set', 'chatgpt'], env)).error().code).toBe('local_account_no_key');
    expect((await cli(['settings', 'key', 'set'], env)).error().message).toMatch(/phantom settings key set <account>/);
    expect(readFileSync(localConfigPath(env), 'utf8')).toBe(before);
    expect(saved.size).toBe(0);
  });

  it('a key pasted where a name goes (the account, --service, --keychain-account) is never printed', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    for (const pasted of ['vck_live_4f9a0c1b2d3e4f5a6b7c8d9e', 'a8f3c2d1e0b94f5a6b7c.Zq7Xy0d1', 'sk-phantom-abc123']) {
      const runs = [
        await cli(['settings', 'key', 'set', pasted], env),
        await cli(['settings', 'key', 'rm', pasted], env),
        await cli(['settings', 'key', 'use-keychain', pasted], env),
        await cli(['settings', 'key', 'use-keychain', 'zai', '--service', pasted], env),
        await cli(['settings', 'key', 'use-keychain', 'zai', '--service', 'strix-llm-api-key', '--keychain-account', pasted], env),
      ];
      for (const r of runs) {
        expect(r.code).toBe(1);
        expect(r.out + r.err).not.toContain(pasted);
      }
    }
  });

  it('an account in local.json named like a key is masked in what set, use-keychain and rm print', async () => {
    const env = kenv();
    const pasted = 'vck_live_4f9a0c1b2d3e4f5a6b7c8d9e';
    writeLocalConfig(env, { ...STARTER, accounts: { ...STARTER.accounts, [pasted]: { provider: 'vercel', signIn: null, host: null }, plan: { provider: 'openai-chatgpt', signIn: { plan: 'chatgpt' } } } });
    const runs = [
      await withStdin(GATEWAY_KEY, () => cli(['settings', 'key', 'set', pasted, '--stdin', '--table'], env)),
      await cli(['settings', 'key', 'use-keychain', pasted, '--service', 'strix-llm-api-key', '--table'], env),
      await cli(['settings', 'key', 'rm', pasted, '--table'], env),
      await cli(['settings', 'key', 'set', 'nope'], env),
    ];
    expect(runs.map((r) => r.code)).toEqual([0, 0, 0, 1]);
    expect(runs[3].error().message).toMatch(/It has gateway, vck_\*\*\*\*;/);
    expect(runs[0].out).toMatch(/Saved the key for vck_\*\*\*\*/);
    for (const r of runs) expect(r.out + r.err).not.toContain(pasted);
  });

  it('a ChatGPT plan account has no key to set', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    writeFileSync(localConfigPath(env), JSON.stringify({ ...STARTER_FILE, accounts: { ...STARTER_FILE.accounts, chatgpt: { kind: 'chatgpt-plan' } } }));
    expect((await cli(['settings', 'key', 'set', 'chatgpt'], env)).error().message).toMatch(/phantom settings chatgpt login/);
  });
});

describe('phantom settings show, for keys', () => {
  it("settings show lists every key account, where its key comes from and whether it's found, never the key", async () => {
    const env = kenv({ AI_GATEWAY_API_KEY: GATEWAY_KEY });
    writeLocalConfig(env, STARTER);
    writeFileSync(
      localConfigPath(env),
      JSON.stringify({
        ...STARTER_FILE,
        accounts: {
          gateway: { kind: 'gateway', keyEnv: 'AI_GATEWAY_API_KEY' },
          zai: { kind: 'zai-coding-plan', key: { from: 'keychain', service: 'strix-llm-api-key', account: 'tessaro' } },
          spare: { kind: 'gateway' },
          chatgpt: { kind: 'chatgpt-plan' },
        },
      }),
    );
    const json = await cli(['settings', 'show', '--json'], env);
    expect(json.json()).toMatchObject({
      keys: [
        { account: 'gateway', kind: 'vercel', label: 'Vercel AI Gateway', source: { from: 'env', name: 'AI_GATEWAY_API_KEY' }, found: true },
        { account: 'zai', kind: 'zai-coding-plan', label: 'Z.AI Coding Plan', source: { from: 'keychain', service: 'strix-llm-api-key', account: 'tessaro' }, found: true },
        { account: 'spare', kind: 'vercel', label: 'Vercel AI Gateway', source: null, found: false, problem: 'no key is set up', fix: 'phantom settings key set spare' },
      ],
    });
    const text = await cli(['settings', 'show', '--table'], env);
    expect(text.out).toContain('gateway (Vercel AI Gateway): environment variable AI_GATEWAY_API_KEY, found');
    expect(text.out).toContain('zai (Z.AI Coding Plan): Keychain item "strix-llm-api-key" (account tessaro), found');
    expect(text.out).toContain('spare (Vercel AI Gateway): not found, no key is set up. Run phantom settings key set spare');
    expect(json.out + text.out + json.err + text.err).not.toContain(GATEWAY_KEY);
    expect(text.out + json.out).not.toContain(ZAI_KEY);
    expect((await cli(['settings', 'key', 'nope'], env)).error().message).toMatch(/phantom settings key takes set, use-keychain, rm or trust/);
  });
});

describe('phantom settings key use-keychain', () => {
  it('points an account at an existing Keychain item without copying it, after checking it can be read', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    const r = await cli(['settings', 'key', 'use-keychain', 'zai', '--service', 'strix-llm-api-key', '--keychain-account', 'tessaro', '--table'], env);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/zai reads its key from the Keychain item "strix-llm-api-key" \(account tessaro\)\. It can be read\./);
    expect(config(env).accounts.zai).toEqual({ kind: 'zai-coding-plan', key: { from: 'keychain', service: 'strix-llm-api-key', account: 'tessaro' }, host: 'https://api.z.ai' });
    expect(security.calls).toContainEqual(['find-generic-password', '-s', 'strix-llm-api-key', '-a', 'tessaro', '-w']);
    expect(saved.size).toBe(0);
    expect(existsSync(savedKeyFile(env, 'zai'))).toBe(false);
    expect(r.out + r.err + stateText(env)).not.toContain(ZAI_KEY);
  });

  it('with no --keychain-account it takes the first item with that service', async () => {
    const env = kenv();
    const r = await cli(['settings', 'key', 'use-keychain', 'zai', '--service', 'strix-llm-api-key', '--json'], env);
    expect(r.json()).toEqual({ account: 'zai', kind: 'zai-coding-plan', label: 'Z.AI Coding Plan', source: { from: 'keychain', service: 'strix-llm-api-key' }, host: 'https://api.z.ai', found: true });
    expect(security.calls).toContainEqual(['find-generic-password', '-s', 'strix-llm-api-key', '-w']);
  });

  it('replaces a key saved before, removing it from phantom', async () => {
    const env = kenv();
    await withStdin(ZAI_KEY, () => cli(['settings', 'key', 'set', 'zai', '--stdin'], env));
    expect(saved.size).toBe(1);
    await cli(['settings', 'key', 'use-keychain', 'zai', '--service', 'strix-llm-api-key'], env);
    expect(saved.size).toBe(0);
    expect(existsSync(savedKeyFile(env, 'zai'))).toBe(false);
  });

  it('refuses an item it cannot read, leaving local.json as it was', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    const before = readFileSync(localConfigPath(env), 'utf8');
    const r = await cli(['settings', 'key', 'use-keychain', 'zai', '--service', 'strix-llm-api-key', '--keychain-account', 'someone-else'], env);
    expect(r.code).toBe(1);
    expect(r.error()).toMatchObject({ code: 'local_keychain_unreadable' });
    expect(r.error().message).toMatch(/Could not read the Keychain item "strix-llm-api-key" \(account someone-else\)/);
    expect(readFileSync(localConfigPath(env), 'utf8')).toBe(before);
    expect((await cli(['settings', 'key', 'use-keychain', 'zai'], env)).error().message).toMatch(/--service <name>/);
  });

  it('reads nothing from security when it exits with an error, even if it printed something', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    security.hitStatus = 36;
    const r = await cli(['settings', 'key', 'use-keychain', 'zai', '--service', 'strix-llm-api-key', '--keychain-account', 'tessaro'], env);
    expect(r.error()).toMatchObject({ code: 'local_keychain_unreadable' });

    writeLocalConfig(env, { ...STARTER, accounts: { ...STARTER.accounts, zai: { provider: 'zai-coding-plan', signIn: { from: 'keychain', service: 'strix-llm-api-key', account: 'tessaro' }, host: null } } });
    const show = await cli(['settings', 'show', '--json'], env);
    expect(show.json().keys).toContainEqual(expect.objectContaining({ account: 'zai', found: false, problem: expect.stringMatching(/could not be read/) }));
    expect(r.out + r.err + show.out).not.toContain(ZAI_KEY);
  });

  it('is macOS only', async () => {
    onPlatform('linux');
    const env = kenv();
    const r = await cli(['settings', 'key', 'use-keychain', 'zai', '--service', 'strix-llm-api-key'], env);
    expect(r.code).toBe(1);
    expect(r.error()).toMatchObject({ code: 'local_keychain_macos_only' });
    expect(r.error().message).toMatch(/only on macOS.*phantom settings key set zai/);
    expect(security.calls).toEqual([]);
  });
});

describe('phantom settings key rm', () => {
  it('removes a saved key and leaves the account with no key source', async () => {
    const env = kenv();
    await withStdin(GATEWAY_KEY, () => cli(['settings', 'key', 'set', 'gateway', '--stdin'], env));
    const r = await cli(['settings', 'key', 'rm', 'gateway', '--json'], env);
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({ account: 'gateway', kind: 'vercel', label: 'Vercel AI Gateway', source: null, host: 'https://ai-gateway.vercel.sh', found: false, problem: 'no key is set up', fix: 'phantom settings key set gateway' });
    expect(saved.size).toBe(0);
    expect(existsSync(savedKeyFile(env, 'gateway'))).toBe(false);
    expect(config(env).accounts.gateway).toEqual({ kind: 'vercel', key: null, host: 'https://ai-gateway.vercel.sh' });
    expect((await cli(['settings', 'key', 'rm', 'gateway'], env)).code).toBe(0);
  });

  it('a Keychain that refuses the delete leaves the key and local.json as they were', async () => {
    const env = kenv();
    await withStdin(GATEWAY_KEY, () => cli(['settings', 'key', 'set', 'gateway', '--stdin'], env));
    vi.mocked(keychain.delete).mockReturnValue(false);
    const r = await cli(['settings', 'key', 'rm', 'gateway'], env);
    expect(r.code).toBe(1);
    expect(r.error()).toMatchObject({ code: 'keychain_failed' });
    expect(config(env).accounts.gateway).toEqual({ kind: 'vercel', key: { from: 'saved' }, host: 'https://ai-gateway.vercel.sh' });
    expect([...saved.values()]).toEqual([GATEWAY_KEY]);
    expect(existsSync(savedKeyFile(env, 'gateway'))).toBe(true);
  });

  it('refuses an account name that reaches outside the state folder, and the file there survives', async () => {
    const root = tmp();
    const env = kenv({ PHANTOM_STATE_DIR: path.join(root, 'state') });
    const victim = path.join(root, 'victim');
    const name = '../../../victim';
    expect(savedKeyFile(env, name)).toBe(victim);
    mkdirSync(stateDir(env), { recursive: true });
    writeFileSync(localConfigPath(env), JSON.stringify({ ...STARTER_FILE, accounts: { ...STARTER_FILE.accounts, [name]: { kind: 'gateway', key: { from: 'env', name: 'OTHER_KEY' } } } }));
    writeFileSync(victim, 'not phantom’s file');

    for (const argv of [
      ['settings', 'key', 'rm', name],
      ['settings', 'key', 'use-keychain', name, '--service', 'strix-llm-api-key'],
      ['settings', 'key', 'set', name, '--stdin'],
    ]) {
      const r = await withStdin(GATEWAY_KEY, () => cli(argv, env));
      expect(r.code).toBe(1);
      expect(readFileSync(victim, 'utf8')).toBe('not phantom’s file');
    }
    expect(saved.size).toBe(0);
  });

  it('an account named like a built-in object field (constructor, toString) is an account like any other', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    const before = readFileSync(localConfigPath(env), 'utf8');
    for (const name of ['constructor', 'toString']) {
      for (const argv of [
        ['settings', 'key', 'set', name, '--stdin'],
        ['settings', 'key', 'use-keychain', name, '--service', 'strix-llm-api-key'],
        ['settings', 'key', 'rm', name],
      ]) {
        const r = await withStdin(GATEWAY_KEY, () => cli(argv, env));
        expect(r.code).toBe(1);
        expect(r.error()).toMatchObject({ code: 'local_account_unknown' });
      }
    }
    expect(readFileSync(localConfigPath(env), 'utf8')).toBe(before);
    expect(saved.size).toBe(0);

    writeLocalConfig(env, { ...STARTER, accounts: { ...STARTER.accounts, constructor: { provider: 'vercel', signIn: null, host: null } } });
    const r = await withStdin(GATEWAY_KEY, () => cli(['settings', 'key', 'set', 'constructor', '--stdin', '--json'], env));
    expect(r.json()).toEqual({ account: 'constructor', kind: 'vercel', label: 'Vercel AI Gateway', source: { from: 'saved' }, host: null, found: true });
    expect(config(env).accounts.constructor).toEqual({ kind: 'vercel', key: { from: 'saved' } });
  });

  it("only forgets a Keychain item it didn't write: the item stays", async () => {
    const env = kenv();
    await cli(['settings', 'key', 'use-keychain', 'zai', '--service', 'strix-llm-api-key', '--keychain-account', 'tessaro'], env);
    const r = await cli(['settings', 'key', 'rm', 'zai', '--table'], env);
    expect(r.out).toMatch(/The Keychain item "strix-llm-api-key" \(account tessaro\) stays/);
    expect(security.calls.every((args) => args[0] === 'find-generic-password')).toBe(true);
    expect(config(env).accounts.zai).toEqual({ kind: 'zai-coding-plan', key: null, host: 'https://api.z.ai' });
  });
});

async function serve(env: Env) {
  let err = '';
  const line = (text: string) => void (err += text + '\n');
  const router = await startRouter({ env, token: RUN_TOKEN, notify: line, warn: line, warnAfterRun: line });
  return { url: router.url, err: () => err, stop: () => router.close() };
}

const refusal = (env: Env) => serve(env).then(() => null, (err: CliError) => ({ code: err.code, message: err.message }));

describe('phantom on this computer, with keys from phantom and the Keychain', () => {
  it('sends the saved Gateway key and the Keychain Z.ai key, never to PHANTOM, and no output, local.json or request log holds either key or the PHANTOM key', async () => {
    const PHANTOM_KEY = 'sk-phantom-planted-made';
    const sent: Array<{ url: string; auth: string | null }> = [];
    const toPhantom: Array<string | null> = [];
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
      if (url === 'https://ai-gateway.vercel.sh/v1/models') return new Response(JSON.stringify(GATEWAY_LIST), { headers: { 'content-type': 'application/json' } });
      if (url.startsWith(BASE)) {
        toPhantom.push(new Headers(init?.headers).get('authorization'));
        const answer = url === `${BASE}/cli-keys` ? { api_key: PHANTOM_KEY } : { tier: 'standard', reason: 'router:fall_open' };
        return new Response(JSON.stringify(answer), { status: url === `${BASE}/cli-keys` ? 201 : 200, headers: { 'content-type': 'application/json' } });
      }
      sent.push({ url, auth: new Headers(init?.headers).get('authorization') });
      return new Response(JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 1 } }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const env = kenv();
    await withStdin(GATEWAY_KEY, () => cli(['settings', 'key', 'set', 'gateway', '--stdin'], env));
    await cli(['settings', 'key', 'use-keychain', 'zai', '--service', 'strix-llm-api-key', '--keychain-account', 'tessaro'], env);
    let output = '';
    for (const target of ['zai:glm-5.4', 'gateway:anthropic/claude-sonnet-5.5']) {
      const config = await cli(['settings', '--standard', target, '--frontier', target], env);
      expect(config.code).toBe(0);
      const server = await serve(env);
      try {
        const response = await asAgent(`${server.url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
        expect(response.status).toBe(200);
        await response.text();
      } finally {
        await server.stop();
      }
      output += config.out + config.err + server.err();
    }

    expect(sent).toEqual([
      { url: 'https://api.z.ai/api/coding/paas/v4/chat/completions', auth: `Bearer ${ZAI_KEY}` },
      { url: 'https://ai-gateway.vercel.sh/v1/chat/completions', auth: `Bearer ${GATEWAY_KEY}` },
    ]);
    expect(toPhantom).toEqual([null, `Bearer ${PHANTOM_KEY}`, `Bearer ${PHANTOM_KEY}`]);
    expect(existsSync(requestLogPaths(env).current)).toBe(true);
    const everything = output + stateText(env);
    for (const key of [GATEWAY_KEY, ZAI_KEY, PHANTOM_KEY]) expect(everything).not.toContain(key);
  });

  it('refuses to start while a tier has no key, naming the command that fixes it', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    await cli(['settings', 'key', 'rm', 'gateway'], env);
    const none = await refusal(env);
    expect(none?.code).toBe('local_key_missing');
    expect(none?.message).toMatch(/No key for gateway: no key is set up\. Run phantom settings key set gateway/);

    writeFileSync(localConfigPath(env), JSON.stringify(STARTER_FILE));
    expect((await refusal(env))?.message).toMatch(/No key for gateway: AI_GATEWAY_API_KEY is not set in this shell\. Run phantom settings key set gateway/);

    security.items.clear();
    await cli(['settings', '--standard', 'zai:glm-5.4'], { ...env, AI_GATEWAY_API_KEY: GATEWAY_KEY });
    const zai = config(env);
    zai.accounts.zai.key = { from: 'keychain', service: 'strix-llm-api-key', account: 'tessaro' };
    writeFileSync(localConfigPath(env), JSON.stringify(zai));
    const gone = await refusal({ ...env, AI_GATEWAY_API_KEY: GATEWAY_KEY });
    expect(gone?.message).toMatch(/No key for zai: the Keychain item "strix-llm-api-key" \(account tessaro\) could not be read.*Run phantom settings key set zai/);
    expect(gone?.message).not.toContain(GATEWAY_KEY);

    onPlatform('linux');
    expect((await refusal({ ...env, AI_GATEWAY_API_KEY: GATEWAY_KEY }))?.message).toMatch(/No key for zai: a Keychain item is read only on macOS/);
  });

  it('refuses a saved key whose file is gone, or whose Keychain item is', async () => {
    const env = kenv();
    writeLocalConfig(env, STARTER);
    await withStdin(GATEWAY_KEY, () => cli(['settings', 'key', 'set', 'gateway', '--stdin'], env));
    saved.clear();
    expect((await refusal(env))?.message).toMatch(/No key for gateway: the saved key could not be read: .*points to a macOS Keychain item that could not be read\. If the Keychain is locked \(common over SSH\), run: security unlock-keychain\. Run phantom settings key set gateway/);
    const { rmSync } = await import('node:fs');
    rmSync(savedKeyFile(env, 'gateway'));
    expect((await refusal(env))?.message).toMatch(/No key for gateway: the saved key is gone\. Run phantom settings key set gateway/);
  });

  it('status shows where each key comes from', async () => {
    const env = kenv();
    await withStdin(GATEWAY_KEY, () => cli(['settings', 'key', 'set', 'gateway', '--stdin'], env));
    await cli(['settings', 'key', 'use-keychain', 'zai', '--service', 'strix-llm-api-key', '--keychain-account', 'tessaro'], env);
    await cli(['settings', '--standard', 'zai:glm-5.4'], env);
    const text = await cli(['settings', 'show', '--table'], env);
    expect(text.out).toContain('Key for zai (Z.AI Coding Plan): Keychain item "strix-llm-api-key" (account tessaro), found');
    expect(text.out).toContain('Key for gateway (Vercel AI Gateway): saved in phantom, found');
    const json = await cli(['settings', 'show', '--json'], env);
    expect(json.json().keys).toEqual([
      { account: 'gateway', kind: 'vercel', label: 'Vercel AI Gateway', source: { from: 'saved' }, host: 'https://ai-gateway.vercel.sh', found: true },
      { account: 'zai', kind: 'zai-coding-plan', label: 'Z.AI Coding Plan', source: { from: 'keychain', service: 'strix-llm-api-key', account: 'tessaro' }, host: 'https://api.z.ai', found: true },
    ]);
    for (const key of [GATEWAY_KEY, ZAI_KEY]) expect(text.out + json.out).not.toContain(key);
  });
});

describe('phantom settings key, for any catalog provider that takes a key', () => {
  const DEEPSEEK_KEY = 'planted-deepseek-placeholder';
  const catalogEnv = () => {
    const env = tenv({ PHANTOM_KEYCHAIN: '0' });
    writeLocalConfig(env, STARTER);
    saveCatalog(env, PROVIDER_GROUPS);
    return env;
  };

  it('key set <provider id> --stdin adds an account of that provider with a saved key, mode 600', async () => {
    const env = catalogEnv();
    const r = await withStdin(DEEPSEEK_KEY, () => cli(['settings', 'key', 'set', 'deepseek', '--stdin', '--json'], env));
    expect(r.code, r.err).toBe(0);
    expect(config(env).accounts.deepseek).toEqual({ kind: 'deepseek', key: { from: 'saved' }, host: 'https://api.deepseek.com' });
    expect(readFileSync(savedKeyFile(env, 'deepseek'), 'utf8')).toBe(DEEPSEEK_KEY);
    expect(mode(savedKeyFile(env, 'deepseek'))).toBe(0o600);
    expect(r.out + r.err + readFileSync(localConfigPath(env), 'utf8')).not.toContain(DEEPSEEK_KEY);
  });

  it('a provider id with a dot is an account name too', async () => {
    const env = catalogEnv();
    expect((await withStdin(DEEPSEEK_KEY, () => cli(['settings', 'key', 'set', 'wafer.ai', '--stdin'], env))).code).toBe(0);
    expect(config(env).accounts['wafer.ai']).toEqual({ kind: 'wafer.ai', key: { from: 'saved' }, host: 'https://pass.wafer.ai' });
  });

  it('zai is the coding plan and zai-api the pay-as-you-go API, each with its own key', async () => {
    const env = catalogEnv();
    await withStdin('planted-plan-key-0000', () => cli(['settings', 'key', 'set', 'zai', '--stdin'], env));
    await withStdin('planted-api-key-0000', () => cli(['settings', 'key', 'set', 'zai-api', '--stdin'], env));
    expect(config(env).accounts.zai).toEqual({ kind: 'zai-coding-plan', key: { from: 'saved' }, host: 'https://api.z.ai' });
    expect(config(env).accounts['zai-api']).toEqual({ kind: 'zai', key: { from: 'saved' }, host: 'https://api.z.ai' });
    expect(readFileSync(savedKeyFile(env, 'zai'), 'utf8')).toBe('planted-plan-key-0000');
    expect(readFileSync(savedKeyFile(env, 'zai-api'), 'utf8')).toBe('planted-api-key-0000');
  });

  it('refuses a provider phantom cannot connect with a key, before asking for one, and leaves local.json as it was', async () => {
    const env = catalogEnv();
    const before = readFileSync(localConfigPath(env), 'utf8');
    for (const [name, code] of [
      ['azure', 'local_provider_address'],
      ['github-copilot', 'local_provider_plan'],
      ['perplexity-agent', 'local_provider_api'],
      ['chatgpt', 'local_account_no_key'],
      ['nope', 'local_account_unknown'],
    ]) {
      const r = await withStdin(DEEPSEEK_KEY, () => cli(['settings', 'key', 'set', name, '--stdin'], env));
      expect(r.code, name).toBe(1);
      expect(r.error().code, name).toBe(code);
      expect(readFileSync(localConfigPath(env), 'utf8'), name).toBe(before);
      expect(existsSync(savedKeyFile(env, name)), name).toBe(false);
    }
  });

  it('askKey ignores named keys (f5, end, ctrl-u), refuses multi-line paste, and cancels on ctrl-c', async () => {
    const { askKey } = await import('../../src/local/keys.mts');
    const { Cancelled } = await import('../../src/core/pick.mts');
    const seq = ['a', 'f5', 'end', 'ctrl-u', 'b', 'line1\nline2', 'c', 'return'];
    let i = 0;
    const io = {
      write: () => {},
      env: kenv(),
      keys: () => ({ next: async () => seq[i++] ?? 'escape', close: () => {} }),
    };
    await expect(askKey(io, 'Key')).resolves.toBe('abc');

    const cancelIo = {
      write: () => {},
      env: kenv(),
      keys: () => ({ next: async () => 'ctrl-c', close: () => {} }),
    };
    await expect(askKey(cancelIo, 'Key')).rejects.toBeInstanceOf(Cancelled);
  });
});
