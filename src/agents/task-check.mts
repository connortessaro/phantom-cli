import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { die } from '../core/errors.mts';

const identity = (info: BigIntStats) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs];

async function capture(files: string[], stopped: () => boolean) {
  const buffer = Buffer.alloc(64 * 1024);
  const stamps = [];
  const contents = createHash('sha256');
  try {
    for (const file of files) {
      if (stopped()) return null;
      const before = await lstat(file, { bigint: true });
      if (!before.isFile()) return null;
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stamp = identity(before);
        if (!isDeepStrictEqual(identity(await handle.stat({ bigint: true })), stamp)) return null;
        const digest = createHash('sha256');
        let remaining = before.size;
        while (remaining > 0n) {
          if (stopped()) return null;
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
          if (!bytesRead) return null;
          digest.update(buffer.subarray(0, bytesRead));
          remaining -= BigInt(bytesRead);
        }
        if (remaining !== 0n || !isDeepStrictEqual(identity(await lstat(file, { bigint: true })), stamp)) return null;
        stamps.push(stamp);
        contents.update(digest.digest());
      } finally {
        await handle.close();
      }
    }
    return { stamps, revision: contents.digest('hex') };
  } catch {
    return null;
  }
}

export type ProtectedCheck = { files: number; revision: string; status: 'changed' | 'unchanged' | 'not-run' };

export async function watchFiles(files: string[], stopped: () => boolean) {
  if (!files.length) return undefined;
  const start = await capture(files, stopped);
  if (!start || stopped()) return undefined;
  const result: ProtectedCheck = { files: files.length, revision: start.revision, status: 'not-run' };
  return {
    result,
    revisionWithIdentity() {
      const identity = start.stamps.map(stamp => stamp.map(String));
      return createHash('sha256').update(JSON.stringify([files, identity, start.revision])).digest('hex');
    },
    async matches() {
      if (result.status === 'changed') return false;
      const current = await capture(files, stopped);
      if (stopped()) return false;
      const same = isDeepStrictEqual(start, current);
      result.status = same ? 'unchanged' : 'changed';
      return same;
    },
  };
}

export async function protectCheck(files: string[], stopped: () => boolean) {
  const guard = await watchFiles(files, stopped);
  if (files.length && !guard && !stopped()) die('Check each protected path. Choose a readable, regular file before starting.', 'task_check_unavailable', 2);
  return guard;
}
