import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makePrivateFolder, writePrivate, type Env } from './state.mts';

export function loadPrivateRecord(file: string): unknown {
  checkFolder(path.dirname(file));
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.nlink !== 1 || info.size > 131072) throw Error();
  return JSON.parse(readFileSync(file, 'utf8'));
}

function checkFolder(folder: string) {
  const info = lstatSync(folder, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw Error();
}

function takeLock(folder: string, ownerPid: number) {
  checkFolder(folder);
  const owner = ownerPid + '-' + randomBytes(8).toString('hex');
  const staged = folder + '-' + owner;
  mkdirSync(staged, { mode: 0o700 });
  const release = (dir: string, name: string) => {
    unlinkSync(path.join(dir, name));
    rmdirSync(dir);
  };
  try {
    writeFileSync(path.join(staged, owner), '', { flag: 'wx', mode: 0o600 });
    try {
      renameSync(staged, folder);
    } catch (error) {
      checkFolder(folder);
      const entries = readdirSync(folder);
      const match = entries.length === 1 && /^([1-9]\d{0,9})-[a-f0-9]{16}$/.exec(entries[0]);
      if (!match) throw error;
      try {
        process.kill(Number(match[1]), 0);
        throw error;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') throw cause;
      }
      release(folder, entries[0]);
      renameSync(staged, folder);
    }
  } catch (error) {
    if (lstatSync(path.join(staged, owner), { throwIfNoEntry: false })) release(staged, owner);
    else rmdirSync(staged);
    throw error;
  }
  return () => release(folder, owner);
}

export function lockPrivateRecord(env: Env, file: string, ownerPid = process.pid) {
  if (!Number.isSafeInteger(ownerPid) || ownerPid < 1 || ownerPid > 2147483647) throw Error();
  const folder = path.dirname(file);
  checkFolder(folder);
  makePrivateFolder(env, folder);
  return takeLock(file + '.lock', ownerPid);
}

export function savePrivateRecord(env: Env, file: string, record: object) {
  if (lstatSync(file + '.' + process.pid + '.tmp', { throwIfNoEntry: false })) throw Error();
  writePrivate(env, file, JSON.stringify(record));
}
