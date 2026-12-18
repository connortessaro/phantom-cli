import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { keychainItems, afterNextLstatOf } = vi.hoisted(() => ({ keychainItems: new Map<string, string>(), afterNextLstatOf: new Map<string, () => void>() }));
vi.mock('node:fs', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((...args: Parameters<typeof orig.lstatSync>) => {
    const found = orig.lstatSync(...args);
    const file = String(args[0]);
    const hook = afterNextLstatOf.get(file);
    afterNextLstatOf.delete(file);
    hook?.();
    return found;
  }) as typeof orig.lstatSync;
  return { ...orig, lstatSync, default: { ...orig, lstatSync } };
});
vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  const spawnSync = ((cmd: string, args: string[], opts: unknown) => {
    if (cmd !== '/usr/bin/security') return orig.spawnSync(cmd, args, opts as never);
    const id = args[args.indexOf('-a') + 1];
    const value = args[0] === 'find-generic-password' ? keychainItems.get(id) : undefined;
    return value === undefined ? { status: 44, stdout: '' } : { status: 0, stdout: Buffer.from(value).toString('base64') + '\n' };
  }) as unknown as typeof orig.spawnSync;
  return { ...orig, spawnSync, default: { ...orig, spawnSync } };
});

import { moveOldStateFolder, stateDir, type MoveStep } from '../../src/core/state.mts';
import { VERSION } from '../../src/core/version.mts';
import { resolveKey } from '../../src/local/keys.mts';
import { readLocalConfig } from '../../src/local/config.mts';
import { STARTER } from '../helpers/fixtures.ts';
import { readSaved } from '../../src/chatgpt/session.mts';
import { cleanDirs, cli, tmp } from '../helpers/env.ts';

afterEach(() => {
  vi.unstubAllEnvs();
  keychainItems.clear();
  afterNextLstatOf.clear();
  cleanDirs();
});

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
const mode = (p: string) => statSync(p).mode & 0o777;
const isLink = (p: string) => lstatSync(p).isSymbolicLink();

function snapshot(folder: string): Record<string, [string, number]> {
  const files: Record<string, [string, number]> = {};
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(folder, file)] = [readFileSync(file, 'utf8'), mode(file)];
  }
  return files;
}

function oldInstall(home = tmp('phantom-home-')) {
  const config = path.join(home, '.config');
  const old = path.join(config, 'phantom-key');
  const write = (rel: string, text: string) => {
    const file = path.join(old, rel);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, text, { mode: 0o600 });
  };
  write('local.json', JSON.stringify({ ...STARTER, accounts: { gateway: { kind: 'gateway', key: { from: 'env', name: 'AI_GATEWAY_API_KEY' } }, zai: { kind: 'zai-coding-plan', key: { from: 'saved' } } } }) + '\n');
  write('local/keys/zai', 'zai-test-key-0001\n');
  write('local/requests.jsonl', '{"id":"r_00000001"}\n');
  write('local/traces/2026-11-30.run_51c0e2aa.jsonl', '{"id":"r_00000001"}\n');
  write('chatgpt/credentials.json', JSON.stringify({ email: 'me@example.com', issuer: 'https://auth.openai.com', subject: 's', client_id: 'oaiapp_x', ext_agent_host_id: 'urn:uuid:x' }) + '\n');
  for (const folder of [old, path.join(old, 'local'), path.join(old, 'local/keys'), path.join(old, 'local/traces'), path.join(old, 'chatgpt')]) chmodSync(folder, 0o700);
  return { home, config, old, current: path.join(config, 'phantom') };
}

function whatPhantomReads(home: string) {
  vi.stubEnv('HOME', home);
  const env = { PHANTOM_KEYCHAIN: '0' };
  return {
    key: resolveKey(env, 'zai', { provider: 'zai-coding-plan', signIn: { from: 'saved' }, host: null }),
    accounts: Object.keys(readLocalConfig(env).accounts),
    signedIn: readSaved(env)?.email,
  };
}

const ALL_OF_IT = { key: { found: true, key: 'zai-test-key-0001' }, accounts: ['gateway', 'zai'], signedIn: 'me@example.com' };

function folderInUse(home: string) {
  vi.stubEnv('HOME', home);
  return stateDir({});
}

function expectMoved(config: string, before: Record<string, [string, number]>) {
  expect(readdirSync(config).sort()).toEqual(['phantom', 'phantom-key']);
  expect(readlinkSync(path.join(config, 'phantom-key'))).toBe('phantom');
  expect(snapshot(path.join(config, 'phantom'))).toEqual(before);
  expect(mode(path.join(config, 'phantom'))).toBe(0o700);
}

function startNode(code: string) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  const done = new Promise<{ code: number | null; out: string; err: string }>((resolve) => child.on('close', (exit) => resolve({ code: exit, out, err })));
  return { child, done, printed: () => out };
}

function node(code: string) {
  const run = startNode(code);
  run.child.stdin.end();
  return run.done;
}

describe('the state folder', () => {
  it('is ~/.config/phantom, or PHANTOM_STATE_DIR when set', () => {
    vi.stubEnv('HOME', '/home/someone');
    expect(stateDir({})).toBe('/home/someone/.config/phantom');
    expect(stateDir({ PHANTOM_STATE_DIR: '/elsewhere' })).toBe('/elsewhere');
  });

  it('is the old folder until it has moved, so a move that never happens hides nothing', () => {
    const { home, old } = oldInstall();
    expect(folderInUse(home)).toBe(old);
    expect(whatPhantomReads(home)).toEqual(ALL_OF_IT);
  });
});

describe('moving ~/.config/phantom-key to ~/.config/phantom', () => {
  it('moves the folder whole, keeps every file and mode, and leaves a link at the old name', () => {
    const { home, config, old, current } = oldInstall();
    const before = snapshot(old);
    expect(moveOldStateFolder({}, config)).toBeNull();
    expectMoved(config, before);
    expect(snapshot(old)).toEqual(before);
    expect(folderInUse(home)).toBe(current);
    expect(whatPhantomReads(home)).toEqual(ALL_OF_IT);
  });

  it('makes the moved folder private (mode 700) when an older phantom left it open (755)', () => {
    const { config, old } = oldInstall();
    chmodSync(old, 0o755);
    const before = snapshot(old);
    expect(moveOldStateFolder({}, config)).toBeNull();
    expectMoved(config, before);
  });

  it('moves nothing when PHANTOM_STATE_DIR is set', () => {
    const { config, old, current } = oldInstall();
    expect(moveOldStateFolder({ PHANTOM_STATE_DIR: path.join(config, 'mine') }, config)).toBeNull();
    expect(isLink(old)).toBe(false);
    expect(existsSync(current)).toBe(false);
  });

  it('does nothing when there is no old folder', () => {
    const config = path.join(tmp('phantom-home-'), '.config');
    expect(moveOldStateFolder({}, config)).toBeNull();
    expect(existsSync(path.join(config, 'phantom-key'))).toBe(false);
    expect(existsSync(path.join(config, 'phantom'))).toBe(false);
  });

  it('makes no link for a new install: ~/.config/phantom holds phantom files and there never was an old folder', () => {
    const config = path.join(tmp('phantom-home-'), '.config');
    mkdirSync(path.join(config, 'phantom'), { recursive: true });
    writeFileSync(path.join(config, 'phantom', 'local.json'), '{}\n');
    expect(moveOldStateFolder({}, config)).toBeNull();
    expect(readdirSync(config)).toEqual(['phantom']);
  });

  it('does nothing the second time: the old name is already a link', () => {
    const { config, current } = oldInstall();
    moveOldStateFolder({}, config);
    const after = snapshot(current);
    expect(moveOldStateFolder({}, config)).toBeNull();
    expectMoved(config, after);
  });

  it('treats an absolute link from the old name to ~/.config/phantom as a finished move', () => {
    const { home, config, old, current } = oldInstall();
    renameSync(old, current);
    symlinkSync(current, old);
    expect(moveOldStateFolder({}, config)).toBeNull();
    expect(readlinkSync(old)).toBe(current);
    expect(folderInUse(home)).toBe(current);
  });

  it('when both folders hold phantom files, uses the new one, leaves the old one as it is, and says so once', () => {
    const { home, config, old, current } = oldInstall();
    mkdirSync(current, { mode: 0o700 });
    writeFileSync(path.join(current, 'local.json'), '{"accounts":{}}\n', { mode: 0o600 });
    const oldBefore = snapshot(old);

    const notice = moveOldStateFolder({}, config);
    expect(notice).toContain(old);
    expect(notice).toContain(current);
    expect(moveOldStateFolder({}, config)).toBeNull();

    expect(isLink(old)).toBe(false);
    expect(snapshot(old)).toEqual(oldBefore);
    expect(readFileSync(path.join(current, 'local.json'), 'utf8')).toBe('{"accounts":{}}\n');
    expect(existsSync(path.join(current, 'local'))).toBe(false);
    expect(folderInUse(home)).toBe(current);
  });

  it.each(['local.json', 'local', 'chatgpt', 'key', 'keys', 'model', 'wallets', 'workspace', 'setup-json-was.json', 'setup-backups.json', 'pending-0123abcd.json'])(
    'counts %s, which a phantom version kept, as phantom\'s: an old folder holding only that is said to be no longer read',
    (name) => {
      const config = path.join(tmp('phantom-home-'), '.config');
      const old = path.join(config, 'phantom-key');
      mkdirSync(old, { recursive: true });
      writeFileSync(path.join(old, name), 'x');
      mkdirSync(path.join(config, 'phantom'));
      writeFileSync(path.join(config, 'phantom', 'local.json'), '{}\n');
      expect(moveOldStateFolder({}, config)).toMatch(/no longer read/);
    },
  );

  it('counts only phantom\'s own files: a .DS_Store in the old folder does not make it "phantom files in both"', () => {
    const config = path.join(tmp('phantom-home-'), '.config');
    const old = path.join(config, 'phantom-key');
    const current = path.join(config, 'phantom');
    mkdirSync(old, { recursive: true });
    writeFileSync(path.join(old, '.DS_Store'), 'finder\n');
    mkdirSync(current);
    writeFileSync(path.join(current, 'local.json'), '{}\n');
    expect(moveOldStateFolder({}, config)).toBeNull();
    expect(readFileSync(path.join(old, '.DS_Store'), 'utf8')).toBe('finder\n');
  });

  it('when ~/.config/phantom is empty, moves into its place', () => {
    const { config, old, current } = oldInstall();
    const before = snapshot(old);
    mkdirSync(current);
    expect(moveOldStateFolder({}, config)).toBeNull();
    expectMoved(config, before);
  });

  it('when ~/.config/phantom holds only other tools\' files, keeps using the old folder, moves nothing, and says so once', () => {
    const { home, config, old, current } = oldInstall();
    const before = snapshot(old);
    mkdirSync(current, { mode: 0o755 });
    writeFileSync(path.join(current, 'bench-gateway.env'), 'AI_GATEWAY_API_KEY=bench\n', { mode: 0o600 });

    const notice = moveOldStateFolder({}, config);
    expect(notice).toContain('bench-gateway.env');
    expect(notice).toContain(old);
    expect(moveOldStateFolder({}, config)).toBeNull();

    expect(snapshot(current)).toEqual({ 'bench-gateway.env': ['AI_GATEWAY_API_KEY=bench\n', 0o600] });
    expect(isLink(old)).toBe(false);
    expect(folderInUse(home)).toBe(old);
    expect(whatPhantomReads(home)).toEqual(ALL_OF_IT);
    expect(Object.keys(snapshot(old)).filter((file) => !(file in before))).toEqual(['state-folder-notice']);
  });

  it('when both folders hold a file of the same name that is not phantom\'s, overwrites neither and keeps using the old folder', () => {
    const { home, config, old, current } = oldInstall();
    writeFileSync(path.join(old, '.DS_Store'), 'old finder\n');
    mkdirSync(current);
    writeFileSync(path.join(current, '.DS_Store'), 'new finder\n');
    expect(moveOldStateFolder({}, config)).toMatch(/\.DS_Store/);
    expect(readFileSync(path.join(old, '.DS_Store'), 'utf8')).toBe('old finder\n');
    expect(readFileSync(path.join(current, '.DS_Store'), 'utf8')).toBe('new finder\n');
    expect(folderInUse(home)).toBe(old);
  });

  it('moves nothing when the old name is a link to a folder elsewhere (dotfiles), and keeps reading it', () => {
    const home = tmp('phantom-home-');
    const { old: dotfiles } = oldInstall(path.join(home, 'dotfiles'));
    const config = path.join(home, '.config');
    const old = path.join(config, 'phantom-key');
    mkdirSync(config);
    symlinkSync(dotfiles, old);
    const before = snapshot(dotfiles);

    const notice = moveOldStateFolder({}, config);
    expect(notice).toContain(dotfiles);
    expect(moveOldStateFolder({}, config)).toBeNull();

    expect(readlinkSync(old)).toBe(dotfiles);
    expect(readdirSync(config)).toEqual(['phantom-key']);
    expect(folderInUse(home)).toBe(old);
    expect(whatPhantomReads(home)).toEqual(ALL_OF_IT);
    expect(Object.keys(snapshot(dotfiles)).filter((file) => !(file in before))).toEqual(['state-folder-notice']);
  });

  it.each([
    ['another tool\'s file', ['bench-gateway.env']],
    ['nothing', []],
  ])('moves nothing through ~/.config/phantom when it is a link to a folder holding %s, and keeps reading the old folder', async (_name, files) => {
    const { home, config, old, current } = oldInstall();
    const linked = path.join(home, 'dotfiles-phantom');
    mkdirSync(linked);
    for (const file of files) writeFileSync(path.join(linked, file), 'K\n');
    symlinkSync(linked, current);
    const before = snapshot(old);

    expect(moveOldStateFolder({}, config)).toContain(current);
    expect(readdirSync(linked)).toEqual(files);
    expect(readdirSync(config).sort()).toEqual(['phantom', 'phantom-key']);
    expect(snapshot(old)).toMatchObject(before);
    expect(isLink(old)).toBe(false);
    expect(folderInUse(home)).toBe(old);
    expect(whatPhantomReads(home)).toEqual(ALL_OF_IT);
    const r = await cli(['--version'], {});
    expect(r).toMatchObject({ code: 0, out: VERSION + '\n', err: '' });
  });

  it('keeps working on the old folder when ~/.config/phantom is a file', async () => {
    const { home, config, old, current } = oldInstall();
    writeFileSync(current, 'not a folder\n');
    expect(moveOldStateFolder({}, config)).toContain(current);
    expect(readFileSync(current, 'utf8')).toBe('not a folder\n');
    expect(isLink(old)).toBe(false);
    expect(folderInUse(home)).toBe(old);
    const r = await cli(['settings', 'show', '--json'], { PHANTOM_KEYCHAIN: '0' });
    expect(r.code).toBe(0);
    expect(r.out).toContain('zai');
  });

  it('keeps its settings under the old name when ~/.config/phantom is a file and there is no old folder', () => {
    const home = tmp('phantom-home-');
    const config = path.join(home, '.config');
    mkdirSync(config);
    writeFileSync(path.join(config, 'phantom'), 'x');
    expect(moveOldStateFolder({}, config)).toContain(path.join(config, 'phantom'));
    expect(folderInUse(home)).toBe(path.join(config, 'phantom-key'));
  });

  it('keeps its settings under the old name when ~/.config/phantom is a link that leads nowhere yet (dotfiles not cloned)', () => {
    const home = tmp('phantom-home-');
    const config = path.join(home, '.config');
    mkdirSync(config);
    symlinkSync(path.join(home, 'dotfiles', 'phantom'), path.join(config, 'phantom'));
    expect(moveOldStateFolder({}, config)).toContain(path.join(config, 'phantom'));
    expect(folderInUse(home)).toBe(path.join(config, 'phantom-key'));
  });

  it('keeps using the old folder, and says why, when ~/.config is read-only', async () => {
    const { home, config, old } = oldInstall();
    const before = snapshot(old);
    chmodSync(config, 0o500);
    try {
      expect(moveOldStateFolder({}, config)).toMatch(/EACCES/);
      expect(readdirSync(config)).toEqual(['phantom-key']);
      expect(snapshot(old)).toMatchObject(before);
      expect(folderInUse(home)).toBe(old);
      expect(whatPhantomReads(home)).toEqual(ALL_OF_IT);
    } finally {
      chmodSync(config, 0o700);
    }
  });

  it('keeps using the old folder, and says why, when a step fails with an error no file system gives', () => {
    const { home, config, old } = oldInstall();
    const before = snapshot(old);
    const notice = moveOldStateFolder({}, config, (step) => {
      if (step === 'rename') throw new Error('disk on fire');
    });
    expect(notice).toMatch(/disk on fire/);
    expect(snapshot(old)).toMatchObject(before);
    expect(folderInUse(home)).toBe(old);
  });

  it('keeps reading the old folder when ~/.config/phantom can\'t be read', () => {
    const { home, config, old, current } = oldInstall();
    mkdirSync(current, { mode: 0o000 });
    try {
      expect(moveOldStateFolder({}, config)).toContain(current);
      expect(folderInUse(home)).toBe(old);
      expect(whatPhantomReads(home)).toEqual(ALL_OF_IT);
    } finally {
      chmodSync(current, 0o700);
    }
  });

  it('throws nothing when ~/.config can\'t be looked into', () => {
    const { home, config } = oldInstall();
    chmodSync(config, 0o000);
    try {
      expect(moveOldStateFolder({}, config)).toMatch(/EACCES/);
      expect(folderInUse(home)).toBe(path.join(config, 'phantom'));
    } finally {
      chmodSync(config, 0o700);
    }
  });

  it('never replaces a file at the old name, even with a link waiting there from a move', () => {
    const config = path.join(tmp('phantom-home-'), '.config');
    mkdirSync(path.join(config, 'phantom'), { recursive: true });
    writeFileSync(path.join(config, 'phantom-key'), 'mine\n');
    symlinkSync('phantom', path.join(config, '.phantom-key-link'));
    moveOldStateFolder({}, config);
    expect(readFileSync(path.join(config, 'phantom-key'), 'utf8')).toBe('mine\n');
  });

  it('says it every time when the folder in use can\'t take the marker that remembers it was said', () => {
    const { config, current } = oldInstall();
    mkdirSync(current, { mode: 0o700 });
    writeFileSync(path.join(current, 'local.json'), '{}\n');
    chmodSync(current, 0o500);
    try {
      expect(moveOldStateFolder({}, config)).toMatch(/no longer read/);
      expect(moveOldStateFolder({}, config)).toMatch(/no longer read/);
    } finally {
      chmodSync(current, 0o700);
    }
  });

  it('does nothing, and throws nothing, when ~/.config itself is a file', () => {
    const home = tmp('phantom-home-');
    writeFileSync(path.join(home, '.config'), 'x');
    expect(moveOldStateFolder({}, path.join(home, '.config'))).toBeNull();
    expect(folderInUse(home)).toBe(path.join(home, '.config', 'phantom'));
  });
});

describe('a move that stops partway', () => {
  async function crashBefore(config: string, step: MoveStep) {
    const r = await node(
      `const { moveOldStateFolder } = await import(${JSON.stringify(path.join(SRC, 'core/state.mts'))});
       moveOldStateFolder({}, ${JSON.stringify(config)}, (step) => { if (step === ${JSON.stringify(step)}) process.exit(9); });`,
    );
    expect(r.code).toBe(9);
  }

  it('after the rename and before the link: phantom reads the moved folder, and the next command makes the link', async () => {
    const { home, config, old, current } = oldInstall();
    const before = snapshot(old);
    await crashBefore(config, 'link');
    expect(existsSync(old)).toBe(false);
    expect(folderInUse(home)).toBe(current);
    expect(whatPhantomReads(home)).toEqual(ALL_OF_IT);

    expect(moveOldStateFolder({}, config)).toBeNull();
    expectMoved(config, before);
  });

  it('a move stopped right after its rename, before the folder was made private, still ends with it private (700)', () => {
    const { config, old, current } = oldInstall();
    chmodSync(old, 0o755);
    symlinkSync('phantom', path.join(config, '.phantom-key-link'));
    renameSync(old, current);
    expect(moveOldStateFolder({}, config)).toBeNull();
    expect(lstatSync(old).isSymbolicLink()).toBe(true);
    expect(statSync(current).mode & 0o777).toBe(0o700);
  });

  it.each(['prepare-link', 'rename'] as const)('before "%s": the next command does the whole move', async (step) => {
    const { home, config, old } = oldInstall();
    chmodSync(old, 0o755);
    const before = snapshot(old);
    await crashBefore(config, step);
    expect(folderInUse(home)).toBe(old);
    expect(whatPhantomReads(home)).toEqual(ALL_OF_IT);

    expect(moveOldStateFolder({}, config)).toBeNull();
    expectMoved(config, before);
  });

  it('before the rename onto an empty ~/.config/phantom: the next command does the whole move', async () => {
    const { config, old, current } = oldInstall();
    mkdirSync(current);
    const before = snapshot(old);
    await crashBefore(config, 'rename');
    expect(moveOldStateFolder({}, config)).toBeNull();
    expectMoved(config, before);
  });
});

describe('several phantom processes moving at once', () => {
  it.each([
    ['prepare-link', false],
    ['rename', false],
    ['link', false],
    ['prepare-link', true],
    ['rename', true],
    ['link', true],
  ] as const)('another one finishing the move just before this one\'s "%s" (empty ~/.config/phantom: %s) ends in one folder and one link', (step, emptyNew) => {
    const { home, config, old, current } = oldInstall();
    if (emptyNew) mkdirSync(current);
    const before = snapshot(old);
    let other: string | null | undefined;
    const notice = moveOldStateFolder({}, config, (now) => {
      if (now === step && other === undefined) other = moveOldStateFolder({}, config);
    });
    expect(other).toBeNull();
    expect(notice).toBeNull();
    expectMoved(config, before);
    expect(whatPhantomReads(home)).toEqual(ALL_OF_IT);
  });

  it('another one finishing the move after this one saw the old folder and before it lists it: no notice, one folder and one link', () => {
    const { home, config, old } = oldInstall();
    const before = snapshot(old);
    let other: string | null | undefined;
    afterNextLstatOf.set(old, () => (other = moveOldStateFolder({}, config)));
    const notice = moveOldStateFolder({}, config);
    expect(other).toBeNull();
    expect(notice).toBeNull();
    expectMoved(config, before);
    expect(whatPhantomReads(home)).toEqual(ALL_OF_IT);
  });

  it('another tool writing into the empty ~/.config/phantom just before the rename: nothing is lost, the old folder stays in use', () => {
    const { home, config, old, current } = oldInstall();
    mkdirSync(current);
    const before = snapshot(old);
    const notice = moveOldStateFolder({}, config, (step) => {
      if (step === 'rename') writeFileSync(path.join(current, 'bench-gateway.env'), 'K\n');
    });
    expect(notice).toContain('bench-gateway.env');
    expect(readFileSync(path.join(current, 'bench-gateway.env'), 'utf8')).toBe('K\n');
    expect(snapshot(old)).toMatchObject(before);
    expect(folderInUse(home)).toBe(old);
  });

  it('eight real processes started at once end in one moved folder and one link', async () => {
    const { config, old } = oldInstall();
    const before = snapshot(old);
    const code = `const { moveOldStateFolder } = await import(${JSON.stringify(path.join(SRC, 'core/state.mts'))});
      console.log(JSON.stringify(moveOldStateFolder({}, ${JSON.stringify(config)})));`;
    const runs = await Promise.all(Array.from({ length: 8 }, () => node(code)));
    for (const r of runs) {
      expect(r.code).toBe(0);
      expect(r.err).toBe('');
      const notice = JSON.parse(r.out);
      expect(notice === null || typeof notice === 'string').toBe(true);
    }
    expectMoved(config, before);
  });

  it('a phantom pi already running on the old path keeps writing its log and ChatGPT sign-in into the moved folder', async () => {
    const { config, old, current } = oldInstall();
    const relay = startNode(
      `const { requestLog } = await import(${JSON.stringify(path.join(SRC, 'local/request-log.mts'))});
       const { saveCredentials } = await import(${JSON.stringify(path.join(SRC, 'chatgpt/session.mts'))});
       const env = { PHANTOM_STATE_DIR: ${JSON.stringify(old)} };
       const warnings = [];
       const log = requestLog({ env, warn: (line) => warnings.push(line) });
       for (let n = 0; n < 20; n++) log.write({ id: 'r_' + n });
       await log.idle();
       console.log('waiting');
       for await (const _ of process.stdin) break;
       for (let n = 20; n < 40; n++) log.write({ id: 'r_' + n });
       await log.idle();
       saveCredentials(env, { email: 'me@example.com', access_token: 'refreshed' });
       console.error(warnings.join(''));`,
    );
    await vi.waitFor(() => expect(relay.printed()).toBe('waiting\n'), { timeout: 5000 });
    expect(moveOldStateFolder({}, config)).toBeNull();
    expect(isLink(old)).toBe(true);
    relay.child.stdin.end('go\n');
    const done = await relay.done;
    expect(done.code).toBe(0);
    expect(done.err.trim()).toBe('');
    const lines = readFileSync(path.join(current, 'local', 'requests.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(41);
    expect(lines.at(-1)).toBe('{"id":"r_39"}');
    expect(JSON.parse(readFileSync(path.join(current, 'chatgpt', 'credentials.json'), 'utf8')).access_token).toBe('refreshed');
    expect(readdirSync(config).sort()).toEqual(['phantom', 'phantom-key']);
  });
});

describe('what phantom reads after the move', () => {
  it('finds a key saved in a file under the old folder, the settings, and the ChatGPT sign-in', () => {
    const { home, config } = oldInstall();
    moveOldStateFolder({}, config);
    expect(whatPhantomReads(home)).toEqual(ALL_OF_IT);
  });

  it('follows a Keychain pointer saved under the old folder: the item is found by its id, which the move leaves alone', () => {
    const { home, config, old } = oldInstall();
    writeFileSync(path.join(old, 'local/keys/zai'), 'pai-keychain:old-folder-item\n', { mode: 0o600 });
    keychainItems.set('old-folder-item', 'value from the Keychain');
    moveOldStateFolder({}, config);
    vi.stubEnv('HOME', home);
    expect(resolveKey({ PHANTOM_KEYCHAIN: '1' }, 'zai', { provider: 'zai-coding-plan', signIn: { from: 'saved' }, host: null })).toEqual({ found: true, key: 'value from the Keychain' });
  });
});

describe('phantom commands', () => {
  it('move the folder before reading settings, and print nothing about it', async () => {
    const { home, old, current } = oldInstall();
    vi.stubEnv('HOME', home);
    const r = await cli(['settings', 'show', '--json'], { PHANTOM_KEYCHAIN: '0' });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(isLink(old)).toBe(true);
    expect(existsSync(path.join(current, 'local.json'))).toBe(true);
    expect(r.out).toContain('zai');
  });

  it('say once that the old folder is no longer read when both are there', async () => {
    const { home, current } = oldInstall();
    mkdirSync(current, { mode: 0o700 });
    writeFileSync(path.join(current, 'local.json'), '{"accounts":{}}\n', { mode: 0o600 });
    vi.stubEnv('HOME', home);
    const first = await cli(['--version'], {});
    expect(first.err).toMatch(/no longer read/);
    const second = await cli(['--version'], {});
    expect(second.err).toBe('');
  });

  it('all still run when the move fails: --version, --help, a typo, and reading settings', async () => {
    const { home, config } = oldInstall();
    vi.stubEnv('HOME', home);
    chmodSync(config, 0o500);
    try {
      const version = await cli(['--version'], {});
      expect(version).toMatchObject({ code: 0, out: VERSION + '\n' });
      expect(version.err).toMatch(/EACCES/);
      expect((await cli(['--help'], {})).code).toBe(0);
      const typo = await cli(['confgi'], {});
      expect(typo.code).toBe(1);
      expect(typo.error().code).toBe('unknown_command');
      const show = await cli(['settings', 'show', '--json'], { PHANTOM_KEYCHAIN: '0' });
      expect(show.code).toBe(0);
      expect(show.out).toContain('zai');
    } finally {
      chmodSync(config, 0o700);
    }
  });
});
