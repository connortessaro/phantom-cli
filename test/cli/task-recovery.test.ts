import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { taskCommand } from '../../src/agents/task.mts';
import { cleanDirs, cli, tenv, tmp } from '../helpers/env.ts';
import { requestRecord } from '../helpers/request-record.ts';

afterEach(cleanDirs);

const session = 'ses_1234567890abcdefghijk';
const retry = '--retry-on-failure';

async function attempt(options: {
  fix?: boolean; passed?: boolean; unknown?: boolean; sessions?: (string | null)[]; max?: number;
  agentExit?: number; preflight?: 'refused' | 'changed' | 'tamper'; text?: boolean; secondPrimary?: boolean;
  changeCheck?: boolean; helperOnly?: boolean; secondExit?: number; enable?: boolean; stopAfterCheck?: boolean;
} = {}) {
  const root = tmp();
  const contract = join(root, 'trusted.json');
  const file = join(root, 'private-result');
  const checker = join(root, 'private-check.cjs');
  const calls = join(root, 'calls');
  writeFileSync(file, options.passed ? 'correct' : 'partial');
  writeFileSync(checker, 'const fs=require("node:fs"); fs.appendFileSync(process.argv[2],"x"); console.log("private-output"); process.exit(fs.readFileSync(process.argv[3],"utf8")==="correct"?0:1)');
  writeFileSync(contract, JSON.stringify({
    version: 1, goal: 'private-goal', files: [file], protect: [checker],
    checks: [
      { id: 'types', criterion: 'Keep the types valid.', command: options.unknown ? ['cannot-find-this-check'] : [process.execPath,'-e','process.exit(0)'] },
      { id: 'behavior', criterion: 'Keep discounts intact.', command: [process.execPath, checker, calls, file] },
    ],
  }));
  let out = '';
  let resume: string[] | null = null;
  let starts = 0;
  const argv = ['task', '--contract', contract, ...(options.enable === false ? [] : [retry]), '--max-requests', String(options.max ?? 6)];
  if (!options.text) argv.push('--json');
  const code = await taskCommand({
    env: tenv({ PATH: process.env.PATH }), argv, flags: {}, subcommand: undefined, table: false, baseUrl: undefined,
    io: { stdout: text => { out += text; }, stderr: () => {}, onTaskStart: async () => { starts++; } },
  }, async input => {
    const task = input.task!;
    const record = () => task.record(task.admit()!, requestRecord(), 'standard', options.helperOnly ? 'Helpers' : 'Main', 'primary', 'zai', 0);
    for (const id of options.sessions ?? [session]) task.recovery?.observe(id);
    record();
    if (options.changeCheck) writeFileSync(checker, 'process.exit(0)');
    const exit = options.agentExit ?? 0;
    if (!task.recovery) return exit;
    const next = await task.recovery.next(exit, async args => {
      expect(args.slice(0, 3)).toEqual(['run', '--session', session]);
      if (options.preflight === 'refused') throw Error('private refusal');
      if (options.preflight === 'changed') writeFileSync(file, 'intervening change');
      if (options.preflight === 'tamper') writeFileSync(checker, 'process.exit(0)');
    });
    expect(await task.recovery.next(exit, async () => { throw Error('duplicate preflight'); })).toBeNull();
    if (options.stopAfterCheck) expect(task.admit()).toBeNull();
    if (!next) return exit;
    resume = next;
    expect(next.at(-1)).toContain('Keep discounts intact.');
    expect(next.at(-1)).not.toContain('Keep the types valid.');
    expect(next.at(-1)).not.toContain(root);
    expect(next.at(-1)).not.toContain('private-output');
    expect(readFileSync(file, 'utf8')).toBe('partial');
    expect(task.recovery.observe(session)).toBe(true);
    expect(task.recovery.observe('ses_another')).toBe(false);
    if (options.secondPrimary !== false) record();
    if (options.fix) writeFileSync(file, 'correct');
    return options.secondExit ?? 0;
  });
  expect(starts).toBe(1);
  for (const privateValue of [session, root, 'private-output', 'private-goal', 'Keep discounts', 'private refusal']) {
    expect(out).not.toContain(privateValue);
  }
  return { code, resume, out, receipt: options.text ? undefined : JSON.parse(out), calls };
}

it('resumes the exact task once, retains the first failure and reruns all checks under one identity', async () => {
  const { receipt, code, calls } = await attempt({ fix: true, max: 2 });
  expect(code).toBe(0);
  expect(readFileSync(calls,'utf8')).toBe('xx');
  expect(receipt).toMatchObject({ version: 3, verdict: 'verified', dispatches: 2,
    checks: [{grade:'pass'},{grade:'pass'}], unresolved: [],
    recovery: { status: 'retried', afterDispatches: 1, checks: [{grade:'pass'},{grade:'fail'}] } });
  expect(receipt.recovery.resultRevision).not.toBe(receipt.resultRevision);
  expect(receipt.recovery.afterElapsedMs).toBeGreaterThanOrEqual(1);
  expect(receipt.recovery.afterElapsedMs).toBeLessThanOrEqual(receipt.elapsedMs);
  expect(receipt.steps.map((s: {attemptId:string}) => s.attemptId)).toEqual([receipt.taskId + ':1',receipt.taskId + ':2']);
  const failed = await attempt();
  expect(failed.code).toBe(1);
  expect(failed.receipt.dispatches).toBe(2);
  expect(readFileSync(failed.calls,'utf8')).toBe('xx');
  const text = (await attempt({ text:true, fix:true })).out;
  expect(text).toContain('Retried once');
  expect(text).toMatch(/Retry added 1 provider call  ·  \d+ ms  ·  cost unknown/);
  expect(text).toContain('2 provider attempts');
});

it('leaves default behavior unchanged and refuses an implicit retry or a third attempt', async () => {
  const legacy = await attempt({ enable:false });
  expect(legacy.receipt.recovery).toBeUndefined();
  expect((await attempt({ enable:false, text:true })).out).not.toContain('Retry added');
  expect(legacy.receipt.dispatches).toBe(1);
  expect((await attempt({ passed:true })).receipt.recovery.status).toBe('not-needed');
  for (const flags of [[retry],[retry+'=1'],[retry,retry]]) {
    expect((await cli(['task','repair',...flags,'--json'],tenv())).error().code).toBe('task_usage');
  }
});

it('skips ambiguous, unsafe and exhausted retries and retains the known result', async () => {
  for (const options of [{ max:1 }, { sessions:[] }, { sessions:[null] }, { sessions:['invalid'] },
    { sessions:[session,'ses_another'] }, { unknown:true }, { agentExit:1 }, { helperOnly:true },
    { preflight:'refused' as const }, { changeCheck:true }]) {
    const result = await attempt(options);
    expect(result.resume).toBeNull();
    expect(result.receipt.recovery.status).toBe('skipped');
    expect(result.receipt.dispatches).toBe(1);
    expect(result.code).not.toBe(0);
  }
  const limit = await attempt({ max:1, text:true });
  expect(limit.out).toContain('request limit');
});

it('invalidates intervening changes and requires successful main work in the second round', async () => {
  for (const preflight of ['changed','tamper'] as const) {
    const result = await attempt({ preflight });
    expect(result.resume).toBeNull();
    expect(result.code).toBe(2);
    expect(result.receipt.resultRevision).toBeNull();
  }
  for (const state of [{ secondPrimary:false }, { secondExit:1 }]) {
    const result = await attempt({ fix:true, ...state });
    expect(result.receipt.verdict).toBe('unknown');
    expect(result.code).toBe(2);
  }
  expect((await attempt({ secondPrimary:false, text:true })).out).toContain('No successful main request during the retry.');
});

it('invalidates the cached result when the task stops before the receipt is final', async () => {
  for (const passed of [true, false]) {
    const result = await attempt({ max: 1, passed, stopAfterCheck: true });
    expect(result.receipt).toMatchObject({ grade: 'unknown', issue: 'stopped', limit: 'request',
      recovery: { status: 'skipped', reason: 'unverified' }, resultRevision: null });
    expect(readFileSync(result.calls, 'utf8')).toBe('x');
  }
});
