// docs: Where phantom keeps a saved secret: in the macOS login Keychain behind a pointer file, or, elsewhere or with PHANTOM_KEYCHAIN=0, in the file itself (mode 600, written whole or not at all). A Keychain that refuses a read, a write or a delete stops the command with a message saying how to unlock it, and a file is never left pointing at nothing
import path from 'node:path';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { die } from './errors.mts';
import { stateDir, writePrivate, type Env } from './state.mts';

/**
 * On macOS, saved keys live in the login Keychain rather than in
 * files. The file stays, holding only a pointer (`pai-keychain:<id>`), so
 * listing and existence checks work the same on every system. Elsewhere, or with PHANTOM_KEYCHAIN=0, the file holds the secret,
 * readable by this user only.
 *
 * Items are written through /usr/bin/security, which the Keychain then trusts
 * to read them back, so there is no prompt. That also means any program
 * running as this user can read them the same way: the Keychain keeps secrets
 * out of files, backups and sync folders, not away from local programs.
 *
 * A secret file written before this is moved into the Keychain the first time
 * it is read, and replaced with a pointer only after the Keychain returns it
 * intact.
 */

const KEYCHAIN_SERVICE = 'pai';
const KEYCHAIN_POINTER = 'pai-keychain:';

/** The exit status `security delete-generic-password` gives when there is no such item (errSecItemNotFound). */
const ITEM_NOT_FOUND = 44;

export const keychain = {
  get(id: string): string | null {
    const r = spawnSync('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', id, '-w'], { encoding: 'utf-8' });
    return r.status === 0 ? Buffer.from(r.stdout.trim(), 'base64').toString('utf-8') : null;
  },
  set(id: string, label: string, value: string): boolean {
    const cmd = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${id} -l "phantom ${label}" -w ${Buffer.from(value, 'utf-8').toString('base64')}\n`;
    return spawnSync('/usr/bin/security', ['-i'], { input: cmd, stdio: ['pipe', 'ignore', 'ignore'] }).status === 0;
  },
  delete(id: string): boolean {
    const { status } = spawnSync('/usr/bin/security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', id], { stdio: 'ignore' });
    return status === 0 || status === ITEM_NOT_FOUND;
  },
};

export function keychainOn(env: Env): boolean {
  const flag = env.PHANTOM_KEYCHAIN ?? env.PAI_KEYCHAIN ?? process.env.PHANTOM_KEYCHAIN ?? process.env.PAI_KEYCHAIN;
  return flag === '1' || (process.platform === 'darwin' && flag !== '0');
}

function keychainId(file: string): string | null {
  if (!existsSync(file)) return null;
  const raw = readFileSync(file, 'utf-8').trim();
  return raw.startsWith(KEYCHAIN_POINTER) ? raw.slice(KEYCHAIN_POINTER.length) : null;
}

export function writeSecret(env: Env, file: string, value: string) {
  if (!keychainOn(env)) {
    writePrivate(env, file, value);
    return;
  }
  const before = keychainId(file);
  const id = before ?? randomBytes(12).toString('hex');
  if (!keychain.set(id, path.relative(stateDir(env), file), value)) {
    die('Could not save to the macOS Keychain. If it is locked (common over SSH), run: security unlock-keychain. Or set PHANTOM_KEYCHAIN=0 to save to a file.', 'keychain_failed');
  }
  try {
    writePrivate(env, file, KEYCHAIN_POINTER + id + '\n');
  } catch (err) {
    if (before === null) keychain.delete(id);
    throw err;
  }
}

export function readSecret(env: Env, file: string): string {
  const raw = readFileSync(file, 'utf-8');
  if (raw.trim().startsWith(KEYCHAIN_POINTER)) {
    const value = keychain.get(raw.trim().slice(KEYCHAIN_POINTER.length));
    if (value === null) die(`${file} points to a macOS Keychain item that could not be read. If the Keychain is locked (common over SSH), run: security unlock-keychain`, 'keychain_failed');
    return value;
  }
  if (keychainOn(env)) {
    const id = randomBytes(12).toString('hex');
    if (keychain.set(id, path.relative(stateDir(env), file), raw)) {
      if (keychain.get(id) === raw) writePrivate(env, file, KEYCHAIN_POINTER + id + '\n');
      else keychain.delete(id);
    }
  }
  return raw;
}

export function removeSecret(file: string) {
  const id = keychainId(file);
  if (id && !keychain.delete(id)) {
    die(`Could not delete the macOS Keychain item ${file} points to, so phantom kept that file. If the Keychain is locked (common over SSH), run: security unlock-keychain, then try again.`, 'keychain_failed');
  }
  rmSync(file);
}
