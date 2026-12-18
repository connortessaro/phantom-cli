import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tenv, cleanDirs } from '../helpers/env.ts';
import { stateDir } from '../../src/core/state.mts';
import { requestLog, requestLogPaths, type RequestRecord } from '../../src/local/request-log.mts';

afterEach(cleanDirs);

let afterSizeCheck: (() => Promise<void>) | null = null;
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    stat: async (file: string) => {
      const result = await fs.stat(file);
      const hook = afterSizeCheck;
      afterSizeCheck = null;
      await hook?.();
      return result;
    },
  };
});

const record = (n: number): RequestRecord => ({
  at: `2026-11-28T10:00:0${n % 10}.000Z`,
  id: `r_0000000${n % 10}`,
  conversation: 'c_aaaa0001',
  messages: 3,
  stream: false,
  picked: 'standard',
  reason: 'router:auto',
  account: 'zai',
  model: 'glm-5.4',
  status: 200,
  outcome: 'ok',
  ms: { decide: 4, first_byte: 120, total: 900 },
  tokens: { in: 100, out: 10 },
});

const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe('local/request-log', () => {
  it('appends one JSON line per request to <state>/local/requests.jsonl, file mode 600 in a mode 700 folder', async () => {
    const env = tenv();
    const log = requestLog({ env, warn: () => {} });
    log.write(record(1));
    log.write(record(2));
    await log.idle();
    const { current } = requestLogPaths(env);
    expect(current).toBe(path.join(stateDir(env), 'local', 'requests.jsonl'));
    expect(lines(current)).toEqual([record(1), record(2)]);
    expect(statSync(current).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(current)).mode & 0o777).toBe(0o700);
  });

  it('past the cap, moves the file to requests.1.jsonl (replacing the older one) and starts a new file', async () => {
    const env = tenv();
    const size = JSON.stringify(record(1)).length + 1;
    const log = requestLog({ env, warn: () => {}, capBytes: size * 2 });
    const { current, previous } = requestLogPaths(env);
    for (const n of [1, 2, 3]) log.write(record(n));
    await log.idle();
    expect(lines(previous)).toEqual([record(1), record(2)]);
    expect(lines(current)).toEqual([record(3)]);
    for (const n of [4, 5]) log.write(record(n));
    await log.idle();
    expect(lines(previous)).toEqual([record(3), record(4)]);
    expect(lines(current)).toEqual([record(5)]);
    expect(statSync(current).mode & 0o777).toBe(0o600);
  });

  it('two runs that both find the file full keep every line: the full file moves aside whole, and both new lines land', async () => {
    const size = JSON.stringify(record(1)).length + 1;
    for (let trial = 0; trial < 20; trial++) {
      const env = tenv();
      const { current, previous } = requestLogPaths(env);
      const full = [record(1), record(2)];
      mkdirSync(path.dirname(current), { recursive: true, mode: 0o700 });
      writeFileSync(current, full.map((r) => JSON.stringify(r) + '\n').join(''), { mode: 0o600 });
      const warnings: string[] = [];
      const runs = [0, 1].map(() => requestLog({ env, warn: (line) => warnings.push(line), capBytes: size * 2 }));
      runs[0].write(record(3));
      runs[1].write(record(4));
      await Promise.all(runs.map((run) => run.idle()));
      expect(warnings).toEqual([]);
      expect(lines(previous)).toEqual(full);
      expect(lines(current).sort((a, b) => a.id.localeCompare(b.id))).toEqual([record(3), record(4)]);
    }
  });

  it('a run that saw the file full after another run moved it keeps the older history', async () => {
    const env = tenv();
    const size = JSON.stringify(record(1)).length + 1;
    const { current, previous } = requestLogPaths(env);
    const full = [record(1), record(2)];
    mkdirSync(path.dirname(current), { recursive: true, mode: 0o700 });
    writeFileSync(current, full.map((r) => JSON.stringify(r) + '\n').join(''), { mode: 0o600 });
    const [first, late] = [0, 1].map(() => requestLog({ env, warn: () => {}, capBytes: size * 2 }));
    afterSizeCheck = async () => {
      first.write(record(3));
      await first.idle();
    };
    late.write(record(4));
    await late.idle();
    expect(lines(previous)).toEqual(full);
    expect(lines(current)).toEqual([record(3), record(4)]);
  });

  it('writes that fail say so on one stderr line, once', async () => {
    const env = tenv();
    mkdirSync(stateDir(env), { recursive: true });
    writeFileSync(path.join(stateDir(env), 'local'), '');
    const warnings: string[] = [];
    const log = requestLog({ env, warn: (line) => warnings.push(line) });
    log.write(record(1));
    log.write(record(2));
    await log.idle();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/could not save the request log/);
    expect(existsSync(requestLogPaths(env).current)).toBe(false);
  });
});

it('round trips the synthetic v2 records shared with downstream readers',async()=>{
  const env=tenv();
  const fixture=readFileSync(path.join(import.meta.dirname,'fixtures/routing-v2.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  const log=requestLog({env,warn:line=>{throw new Error(line)}});
  for(const request of fixture) log.write(request);
  await log.idle();
  expect(lines(requestLogPaths(env).current)).toEqual(fixture);
});
