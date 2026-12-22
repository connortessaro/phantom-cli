import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makePrivateFolder, stateDir, writePrivate, type Env } from '../core/state.mts';

let embedded: string | undefined;

export function registerMenu(file: string) {
  embedded = file;
}

export function startMenu(env: Env, warn: (line: string) => void) {
  if (process.platform !== 'darwin' || !embedded) return;
  const failed = () => warn('Cannot start the menu bar monitor. Run phantom status --local for activity.\n');
  try {
    const folder = path.resolve(stateDir(env));
    makePrivateFolder(env, folder);
    const binary = readFileSync(embedded);
    const name = 'monitor-' + createHash('sha256').update(binary).digest('hex').slice(0, 16);
    const file = path.join(folder, name);
    if (!existsSync(file) || !readFileSync(file).equals(binary)) {
      const staged = file + '.' + process.pid;
      writeFileSync(staged, binary, { flag: 'wx', mode: 0o700 });
      chmodSync(staged, 0o700);
      renameSync(staged, file);
    }
    const current = path.join(folder, 'monitor-current');
    const previous = existsSync(current) ? readFileSync(current, 'utf8') : '';
    if (previous !== name) writePrivate(env, current, name);
    const handoff = previous !== '' && previous !== name;
    const child = spawn(file, [folder, handoff ? 'replace' : 'start'], { cwd: folder, env: { HOME: env.HOME, PATH: '/usr/bin:/bin' }, stdio: 'ignore', detached: true });
    child.on('error', failed);
    child.on('exit', (code) => { if (code) failed(); });
    child.unref();
  } catch {
    failed();
  }
}
