import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { run } from '../../src/cli/run.mts';
import { scriptedKeys } from './scripted-keys.ts';
import { BASE } from './fetch.ts';

export type Env = Record<string, string | undefined>;

const dirs: string[] = [];

export function tmp(prefix = 'phantom-test-'): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

export function tenv(extra: Env = {}): Env {
  return { PHANTOM_STATE_DIR: tmp('phantom-state-'), HOME: tmp('phantom-home-'), PHANTOM_BASE_URL: BASE, PHANTOM_CATALOG_URL: 'off', ...extra };
}

export function cleanDirs(): void {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
    }
  }
}

export async function cli(
  argv: string[],
  env: Env,
  opts: { isTTY?: boolean; stdoutIsTTY?: boolean; columns?: number; ask?: (question: string) => Promise<string>; keys?: string[] } = {},
) {
  let o = '';
  let e = '';
  const code = await run(argv, env, {
    stdout: (s) => void (o += s),
    stderr: (s) => void (e += s),
    isTTY: opts.isTTY,
    stdoutIsTTY: opts.stdoutIsTTY,
    columns: opts.columns,
    ask: opts.ask,
    keys: opts.keys ? scriptedKeys(opts.keys) : undefined,
  });
  return {
    code,
    out: o,
    err: e,
    json: () => JSON.parse(o),
    error: () => JSON.parse(e.trim().split('\n').pop()!).error as { code: string; message: string; status?: number },
  };
}

export async function withStdin<T>(text: string, fn: () => Promise<T>, isTTY = false): Promise<T> {
  const stream = Readable.from(text ? [Buffer.from(text)] : []) as Readable & { isTTY?: boolean };
  stream.isTTY = isTTY;
  const orig = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'stdin', orig);
  }
}
