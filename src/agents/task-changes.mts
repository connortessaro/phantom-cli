import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { promisify } from 'node:util';
import type { Env } from '../core/state.mts';
import { shown } from '../local/redact.mts';

const run = promisify(execFile);
type Entry = { staged?: string; unstaged?: string; untracked?: string };
type Snapshot = { head: string; branch: string; prefix: string; entries: Map<string, Entry> };

function stamp(path: string) {
  const stat = lstatSync(path, { bigint: true });
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

export async function workspaceSnapshot(env: Env, deadline: number, signal: AbortSignal): Promise<Snapshot | null> {
  const end = Math.min(deadline, performance.now() + 3_000);
  const git = async (...args: string[]) => {
    const timeout = Math.ceil(end - performance.now());
    if (timeout <= 0 || signal.aborted) return null;
    const { stdout } = await run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
      encoding: 'buffer', signal, timeout, killSignal: 'SIGKILL', maxBuffer: 2_000_000,
    });
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout);
  };
  try {
    const location = await git('rev-parse', '--show-prefix');
    if (!location?.endsWith('\n')) return null;
    const prefix = location.slice(0, -1);
    const status = await git('status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--no-renames', '--untracked-files=all', '-z', '--', '.');
    if (!status?.endsWith('\0')) return null;
    const entries = new Map<string, Entry>();
    let head = '', branch = '';
    for (const row of status.slice(0, -1).split('\0')) {
      if (performance.now() >= end || signal.aborted) return null;
      if (row.startsWith('# ')) {
        if (row.startsWith('# branch.oid ')) head = row;
        if (row.startsWith('# branch.head ')) branch = row;
        continue;
      }
      const untracked = row.startsWith('? ');
      const tracked = /^1 ([.MTAD])([.MTAD]) N\.\.\. [0-7]{6} ([0-7]{6}) [0-7]{6} [a-f0-9]+ ([a-f0-9]+) (.+)$/s.exec(row);
      const name = untracked ? row.slice(2) : tracked?.[5];
      if (!name?.startsWith(prefix)) return null;
      const file = name.slice(prefix.length);
      if (file.split('/').some(part => !part || part === '.' || part === '..')) return null;
      const entry = entries.get(file) ?? {};
      if (tracked) {
        const [, index, worktree, mode, object] = tracked;
        if (index !== '.') entry.staged = [index, mode, object].join('/');
        if (worktree !== '.') entry.unstaged = worktree === 'D' ? 'deleted' : stamp(file);
      } else {
        entry.untracked = stamp(file);
      }
      entries.set(file, entry);
    }
    return head && branch ? { head, branch, prefix, entries } : null;
  } catch {
    return null;
  }
}

export function compareWorkspace(before: Snapshot | null, after: Snapshot | null) {
  if (!before || !after) return { state: 'unavailable' } as const;
  if (before.head !== after.head || before.branch !== after.branch || before.prefix !== after.prefix) {
    return { state: 'base-changed' } as const;
  }
  const paths = new Set([...before.entries.keys(), ...after.entries.keys()]);
  const changed = [...paths].filter(file => {
    const start = before.entries.get(file), finish = after.entries.get(file);
    return !start || !finish || start.staged !== finish.staged || start.unstaged !== finish.unstaged || start.untracked !== finish.untracked;
  });
  const final = { staged: 0, unstaged: 0, untracked: 0, noLongerListed: 0 };
  let alreadyDirty = 0;
  const lines: string[] = [];
  for (const file of changed) {
    const entry = after.entries.get(file);
    const existed = before.entries.has(file);
    if (existed) alreadyDirty++;
    const labels = [];
    for (const kind of ['staged', 'unstaged', 'untracked'] as const) {
      if (!entry?.[kind]) continue;
      final[kind]++;
      labels.push(kind);
    }
    if (!entry) {
      final.noLongerListed++;
      labels.push('no longer listed by Git');
    }
    if (lines.length < 12) {
      const name = shown(JSON.stringify(file)).replace(/[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/gu, '?');
      lines.push('    ' + name + '  ·  ' + labels.join(' and ') + (existed ? '  ·  previously dirty' : ''));
    }
  }
  const summary = { state: 'observed', attribution: 'unknown', dirtyAtStart: before.entries.size, alreadyDirty, final } as const;
  return { state: 'observed', count: changed.length, summary, lines } as const;
}

export type WorkspaceComparison = ReturnType<typeof compareWorkspace>;

export function workspaceLines(comparison: WorkspaceComparison) {
  if (comparison.state === 'base-changed') return ['  Working tree comparison unavailable. The Git base changed.'];
  if (comparison.state === 'unavailable') return ['  Working tree comparison unavailable'];
  return [
    '  Working tree changes  ' + comparison.count + '  ·  Git-visible paths only',
    ...(comparison.count ? ['  Author unknown. Concurrent edits may be included.'] : []),
    ...comparison.lines,
    ...(comparison.count > comparison.lines.length ? ['    … and ' + (comparison.count - comparison.lines.length) + ' more'] : []),
  ];
}
