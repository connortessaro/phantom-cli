import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const installScript = fileURLToPath(new URL('../install.sh', import.meta.url));
const folders: string[] = [];

function tmp(prefix: string): string {
  const folder = mkdtempSync(path.join(tmpdir(), prefix));
  folders.push(folder);
  return folder;
}

function cleanDirs(): void {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
}
const hostSystem = process.platform === 'darwin' ? 'macos' : 'linux';
const hostCpu = process.arch;
const hostTarball = `phantom-${hostSystem}-${hostCpu}.tar.gz`;
const FAKE_PHANTOM = '#!/bin/sh\necho "9.9.9"\n';

let releases: Server;
let base = '';
let requests: string[] = [];
let files: Record<string, Buffer | string> = {};

function makeTarball(content = FAKE_PHANTOM): Buffer {
  const folder = tmp('tarball-');
  writeFileSync(path.join(folder, 'phantom'), content);
  chmodSync(path.join(folder, 'phantom'), 0o755);
  const file = path.join(folder, 'phantom.tgz');
  execFileSync('tar', ['-czf', file, '-C', folder, 'phantom']);
  return readFileSync(file);
}

const sha256Of = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function publish(version: string, tarball: Buffer, { checksum = sha256Of(tarball), tag = 'latest' } = {}) {
  const sums = `${checksum}  ${hostTarball}\n`;
  for (const prefix of [`/releases/download/${version}`, ...(tag === 'latest' ? ['/releases/latest/download'] : [])]) {
    files[`${prefix}/${hostTarball}`] = tarball;
    files[`${prefix}/SHA256SUMS`] = sums;
  }
}

beforeEach(async () => {
  requests = [];
  files = {};
  releases = createServer((req, res) => {
    requests.push(req.url ?? '');
    const file = files[req.url ?? ''];
    if (file !== undefined) return void res.end(file);
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise<void>((resolve) => releases.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(releases.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => releases.close(() => resolve()));
  cleanDirs();
});

function shim(folder: string, name: string, script: string): void {
  writeFileSync(path.join(folder, name), `#!/bin/sh\n${script}\n`);
  chmodSync(path.join(folder, name), 0o755);
}

const startupFileNames = ['.zshrc', '.bashrc', '.bash_profile', '.config/fish/conf.d/phantom.fish'];
const startupFilesIn = (home: string) => startupFileNames.filter((name) => existsSync(path.join(home, name)));
const bareEnv = (home: string): NodeJS.ProcessEnv => ({ NODE_ENV: 'test', HOME: home, PATH: '/usr/bin:/bin' });
const phantomAfterSourcing = (home: string, startupFile: string) =>
  execFileSync('sh', ['-c', `. "${startupFile}"; phantom --version`], { env: bareEnv(home), encoding: 'utf8' });

function install(env: Record<string, string> = {}, { shims = {} }: { shims?: Record<string, string> } = {}) {
  const home = tmp('install-home-');
  const shimFolder = tmp('install-shims-');
  for (const [name, script] of Object.entries(shims)) shim(shimFolder, name, script);
  const installDir = path.join(home, 'chosen', 'bin');
  const fullEnv: NodeJS.ProcessEnv = { NODE_ENV: 'test', HOME: home, SHELL: '/bin/tcsh', PATH: `${shimFolder}:/usr/bin:/bin:/usr/sbin:/sbin`, PHANTOM_RELEASES_URL: `${base}/releases`, PHANTOM_INSTALL_DIR: installDir, ...env };
  return new Promise<{ code: number | null; out: string; err: string; installDir: string; home: string }>((resolve) => {
    const child = spawn('sh', [installScript], { env: fullEnv });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('close', (code) => resolve({ code, out, err, installDir, home }));
  });
}

describe('install.sh', () => {
  it('installs the latest phantom for this computer into the chosen folder as an executable with the release file inside', async () => {
    publish('9.9.9', makeTarball());
    const run = await install();
    expect(run.code, run.err).toBe(0);
    const installed = path.join(run.installDir, 'phantom');
    expect(readFileSync(installed, 'utf8')).toBe(FAKE_PHANTOM);
    expect(statSync(installed).mode & 0o777).toBe(0o755);
    expect(run.out).toContain('phantom 9.9.9');
    expect(run.out).toContain(installed);
  });

  it('exits 1 and says so when the installed file cannot run', async () => {
    publish('9.9.9', makeTarball('#!/bin/sh\nexit 1\n'));
    const run = await install();
    expect(run.code).toBe(1);
    expect(run.err).toContain('could not run');
  });

  it('installs into ~/.local/bin when no folder is chosen', async () => {
    publish('9.9.9', makeTarball());
    const home = tmp('install-home-');
    const run = await install({ HOME: home, PHANTOM_INSTALL_DIR: '' });
    expect(run.code, run.err).toBe(0);
    expect(existsSync(path.join(home, '.local', 'bin', 'phantom'))).toBe(true);
  });

  it('installs the version PHANTOM_VERSION names', async () => {
    publish('1.2.3', makeTarball('#!/bin/sh\necho "1.2.3"\n'), { tag: 'old' });
    publish('9.9.9', makeTarball());
    const run = await install({ PHANTOM_VERSION: '1.2.3' });
    expect(run.code, run.err).toBe(0);
    expect(requests[0]).toBe('/releases/download/1.2.3/SHA256SUMS');
    expect(run.out).toContain('phantom 1.2.3');
  });

  it('refuses a file that does not match the release checksum, and installs nothing', async () => {
    publish('9.9.9', makeTarball(), { checksum: sha256Of(Buffer.from('some other file')) });
    const run = await install();
    expect(run.code).toBe(1);
    expect(run.err).toContain('checksum');
    expect(existsSync(path.join(run.installDir, 'phantom'))).toBe(false);
  });

  it('keeps the phantom already installed when the new download is refused', async () => {
    publish('9.9.9', makeTarball(), { checksum: sha256Of(Buffer.from('some other file')) });
    const home = tmp('install-home-');
    const installDir = path.join(home, 'chosen', 'bin');
    mkdirSync(installDir, { recursive: true });
    writeFileSync(path.join(installDir, 'phantom'), 'old phantom');
    const run = await install({ HOME: home, PHANTOM_INSTALL_DIR: installDir });
    expect(run.code).toBe(1);
    expect(readFileSync(path.join(installDir, 'phantom'), 'utf8')).toBe('old phantom');
  });

  it('says so when the release has no such version', async () => {
    const run = await install({ PHANTOM_VERSION: '0.0.1' });
    expect(run.code).toBe(1);
    expect(run.err).toContain('0.0.1');
    expect(existsSync(path.join(run.installDir, 'phantom'))).toBe(false);
  });

  it('tells the person how to put the folder on PATH when it is not there, and says nothing when it is', async () => {
    publish('9.9.9', makeTarball());
    const off = await install();
    expect(off.out).toContain(`export PATH="${off.installDir}:$PATH"`);
    const home = tmp('install-home-');
    const installDir = path.join(home, 'bin');
    const on = await install({ HOME: home, PHANTOM_INSTALL_DIR: installDir, PATH: `${installDir}:/usr/bin:/bin` });
    expect(on.out).not.toContain('export PATH');
  });

  it('warns when another phantom comes first on PATH, names it, and still exits 0', async () => {
    publish('9.9.9', makeTarball());
    const home = tmp('install-home-');
    const installDir = path.join(home, 'bin');
    const otherDir = path.join(tmp('other-phantom-'), 'bin');
    mkdirSync(otherDir, { recursive: true });
    shim(otherDir, 'phantom', 'echo old phantom');
    const run = await install({ HOME: home, PHANTOM_INSTALL_DIR: installDir, PATH: `${otherDir}:${installDir}:/usr/bin:/bin` });
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(`${otherDir}/phantom comes first on your PATH`);
    expect(run.out).toContain(`export PATH="${installDir}:$PATH"`);
  });

  it('says how to remove the phantom the old installer made in ~/.phantom when that one comes first', async () => {
    publish('9.9.9', makeTarball());
    const home = tmp('install-home-');
    const installDir = path.join(home, '.local', 'bin');
    const oldDir = path.join(home, '.phantom', 'bin');
    mkdirSync(oldDir, { recursive: true });
    shim(oldDir, 'phantom', 'echo old phantom');
    const run = await install({ HOME: home, PHANTOM_INSTALL_DIR: installDir, PATH: `${oldDir}:${installDir}:/usr/bin:/bin` });
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain('rm -rf ~/.phantom');
  });

  it('does not warn when the phantom it installed is the one PATH finds', async () => {
    publish('9.9.9', makeTarball());
    const home = tmp('install-home-');
    const installDir = path.join(home, 'bin');
    const run = await install({ HOME: home, PHANTOM_INSTALL_DIR: installDir, PATH: `${installDir}:/usr/bin:/bin` });
    expect(run.out).not.toContain('comes first');
    expect(run.out).not.toContain('export PATH');
    expect(startupFilesIn(home)).toEqual([]);
  });

  it('puts the folder on PATH through the zsh startup file, so a new terminal runs phantom, and adds it once', async () => {
    publish('9.9.9', makeTarball());
    const first = await install({ SHELL: '/bin/zsh' });
    expect(first.code, first.err).toBe(0);
    const startupFile = path.join(first.home, '.zshrc');
    expect(phantomAfterSourcing(first.home, startupFile)).toBe('9.9.9\n');
    const before = readFileSync(startupFile, 'utf8');
    const second = await install({ HOME: first.home, PHANTOM_INSTALL_DIR: first.installDir, SHELL: '/bin/zsh' });
    expect(second.code, second.err).toBe(0);
    expect(readFileSync(startupFile, 'utf8')).toBe(before);
  });

  it('writes one startup file for bash, and a new bash finds phantom through it', async () => {
    publish('9.9.9', makeTarball());
    const run = await install({ SHELL: '/bin/bash' });
    expect(run.code, run.err).toBe(0);
    const written = startupFilesIn(run.home);
    expect(written).toHaveLength(1);
    expect(phantomAfterSourcing(run.home, path.join(run.home, written[0]))).toBe('9.9.9\n');
  });

  it('writes the fish startup file with the install folder in it', async () => {
    publish('9.9.9', makeTarball());
    const run = await install({ SHELL: '/usr/bin/fish' });
    expect(run.code, run.err).toBe(0);
    expect(readFileSync(path.join(run.home, '.config/fish/conf.d/phantom.fish'), 'utf8')).toContain(run.installDir);
  });

  it('writes no startup file for a shell it does not know, and prints the export line instead', async () => {
    publish('9.9.9', makeTarball());
    const run = await install({ SHELL: '/bin/tcsh' });
    expect(run.code, run.err).toBe(0);
    expect(startupFilesIn(run.home)).toEqual([]);
    expect(run.out).toContain(`export PATH="${run.installDir}:$PATH"`);
  });

  it('keeps the phantom already installed when the new file cannot run, and installs nothing', async () => {
    publish('9.9.9', makeTarball('#!/bin/sh\nexit 1\n'));
    const home = tmp('install-home-');
    const installDir = path.join(home, 'bin');
    const oldPhantom = '#!/bin/sh\necho old phantom\n';
    mkdirSync(installDir, { recursive: true });
    writeFileSync(path.join(installDir, 'phantom'), oldPhantom);
    chmodSync(path.join(installDir, 'phantom'), 0o755);
    const run = await install({ HOME: home, PHANTOM_INSTALL_DIR: installDir });
    expect(run.code).toBe(1);
    expect(run.out).not.toContain('is installed');
    expect(readdirSync(installDir)).toEqual(['phantom']);
    expect(readFileSync(path.join(installDir, 'phantom'), 'utf8')).toBe(oldPhantom);
  });

  it('leaves nothing behind in the install folder when copying the file into it fails', async () => {
    publish('9.9.9', makeTarball());
    const home = tmp('install-home-');
    const installDir = path.join(home, 'bin');
    mkdirSync(installDir, { recursive: true });
    writeFileSync(path.join(installDir, 'phantom'), 'old phantom');
    const run = await install({ HOME: home, PHANTOM_INSTALL_DIR: installDir }, { shims: { cp: 'echo partial > "$2"; exit 1' } });
    expect(run.code).not.toBe(0);
    expect(readdirSync(installDir)).toEqual(['phantom']);
    expect(readFileSync(path.join(installDir, 'phantom'), 'utf8')).toBe('old phantom');
  });

  it('prints a remove command that removes only ~/.phantom when pasted, even with a space in HOME', async () => {
    publish('9.9.9', makeTarball());
    const parent = tmp('install-parent-');
    const home = path.join(parent, 'my home');
    const installDir = path.join(home, '.local', 'bin');
    const oldDir = path.join(home, '.phantom', 'bin');
    mkdirSync(oldDir, { recursive: true });
    shim(oldDir, 'phantom', 'echo old phantom');
    mkdirSync(path.join(parent, 'my'));
    writeFileSync(path.join(parent, 'my', 'keep.txt'), 'keep');
    const run = await install({ HOME: home, PHANTOM_INSTALL_DIR: installDir, PATH: `${oldDir}:${installDir}:/usr/bin:/bin` });
    const removeCommand = run.out.split('\n').find((line) => line.includes('rm -rf'))?.replace(/^.*Remove it with: /, '');
    expect(removeCommand).toBeDefined();
    execFileSync('sh', ['-c', removeCommand as string], { cwd: parent, env: bareEnv(home) });
    expect(existsSync(path.join(home, '.phantom'))).toBe(false);
    expect(readFileSync(path.join(parent, 'my', 'keep.txt'), 'utf8')).toBe('keep');
    expect(existsSync(path.join(installDir, 'phantom'))).toBe(true);
  });

  it('treats a PATH entry with a trailing slash as the same folder', async () => {
    publish('9.9.9', makeTarball());
    const home = tmp('install-home-');
    const installDir = path.join(home, 'bin');
    const run = await install({ HOME: home, PHANTOM_INSTALL_DIR: installDir, SHELL: '/bin/zsh', PATH: `${installDir}/:/usr/bin:/bin` });
    expect(run.code, run.err).toBe(0);
    expect(run.out).not.toContain('PATH');
    expect(startupFilesIn(home)).toEqual([]);
  });

  it('stays quiet when the phantom PATH finds is a link to the file it installed', async () => {
    publish('9.9.9', makeTarball());
    const home = tmp('install-home-');
    const installDir = path.join(home, 'real', 'bin');
    const linkDir = path.join(home, 'link');
    mkdirSync(linkDir, { recursive: true });
    await install({ HOME: home, PHANTOM_INSTALL_DIR: installDir });
    symlinkSync(path.join(installDir, 'phantom'), path.join(linkDir, 'phantom'));
    const run = await install({ HOME: home, PHANTOM_INSTALL_DIR: installDir, SHELL: '/bin/zsh', PATH: `${linkDir}:/usr/bin:/bin` });
    expect(run.code, run.err).toBe(0);
    expect(run.out).not.toContain('comes first');
    expect(startupFilesIn(home)).toEqual([]);
  });

  it('stops on an operating system it has no build for', async () => {
    const run = await install({}, { shims: { uname: 'echo FreeBSD' } });
    expect(run.code).toBe(1);
    expect(run.err).toContain('FreeBSD');
    expect(run.err).not.toContain('npm');
    expect(requests).toEqual([]);
  });

  it('stops on Linux with musl, such as Alpine, because the router needs glibc', async () => {
    const run = await install({}, { shims: { uname: 'case "$1" in -s) echo Linux;; *) echo x86_64;; esac', ldd: 'echo "musl libc (x86_64)"' } });
    expect(run.code).toBe(1);
    expect(run.err).toContain('musl');
    expect(requests).toEqual([]);
  });

  it('stops on a glibc older than 2.34 and says which one it found', async () => {
    const run = await install({}, { shims: { uname: 'case "$1" in -s) echo Linux;; *) echo x86_64;; esac', ldd: 'echo "ldd (Ubuntu GLIBC 2.31-0ubuntu9) 2.31"', getconf: 'echo "glibc 2.31"' } });
    expect(run.code).toBe(1);
    expect(run.err).toContain('2.31');
    expect(run.err).toContain('2.34');
    expect(requests).toEqual([]);
  });
});
