import { existsSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { taskCommand, type TaskSession } from '../../src/agents/task.mts';
import { requestRecord } from '../helpers/request-record.ts';
import { pricedRequest } from '../helpers/priced-request.ts';
import { cli, cleanDirs, tenv, tmp } from '../helpers/env.ts';

afterEach(cleanDirs);

it('offers a verified OpenCode task and rejects malformed options before launching', async () => {
  const env = tenv();
  expect((await cli(['task', '--help'], env)).out).toContain('node --test');
  for (const args of [[], [''], ['fix', '--'], ['fix', 'extra'], ['fix', '--max-requests=0'], ['fix', '--timeout-seconds=-1'], ['fix', '--json=no'], ['fix', '--max-requests', '2', '--max-requests', '3']]) {
    expect((await cli(['task', ...args], env)).error().code).toBe('task_usage');
  }
  expect((await cli(['task', 'fix it', '--', 'node', '--test'], env)).error().code).toBe('no_key');
});

async function execute(args: string[], run: (task: TaskSession) => Promise<number> | number, path = process.env.PATH,
  onTaskStart?: (taskId: string) => Promise<void>) {
  const env = tenv({ PATH: path, OPENAI_API_KEY: 'private-fixture', PHANTOM_AGENT_TOKEN: 'relay-token' });
  let out = '';
  const code = await taskCommand({
    env, argv: ['task', 'private goal', ...args], flags: {}, subcommand: undefined, table: false, baseUrl: undefined,
    io: { stdout: line => { out += line; }, stderr: () => {}, onTaskStart },
  }, async command => {
    expect(command.argv).toEqual(['opencode', '--', 'run', 'private goal']);
    return run(command.task!);
  });
  expect(out).not.toContain('private goal');
  expect(out).not.toContain('private-fixture');
  return { code, out };
}

it('accepts an exact dollar cap and refuses a dispatch without a quote', async () => {
  for (const value of ['0', '01', '0.0000001', '1.', '-1', '+2', '1e4', 'Infinity', '1,00', '1000000']) {
    expect((await cli(['task', 'fix', '--max-usd=' + value], tenv())).error().code).toBe('task_usage');
  }
  for (const [value, capMicroUsd] of [['40', 40000000], ['1.23', 1230000], ['0.000001', 1]] as const) {
    const { code, out } = await execute(['--json', '--max-usd=' + value], task => {
      expect(task.admit()).toBeNull();
      expect(task.mayRoute()).toBe(false);
      return 1;
    });
    expect(code).toBe(2);
    expect(JSON.parse(out)).toMatchObject({ dispatches: 0, limit: 'unpriced', budget: {
      capMicroUsd, reservedMicroUsd: 0, accountedMicroUsd: 0, remainingMicroUsd: capMicroUsd,
    } });
  }
});

it('commits the task identity before launch and never reuses it for an identical goal', async () => {
  const identities = new Set<string>();
  for (let n = 0; n < 2; n++) {
    let started: string | undefined;
    const result = await execute(['--json'], task => {
      expect(started).toMatch(/^[0-9a-f-]{36}$/);
      return success(task);
    }, undefined, async id => {
      await Promise.resolve();
      started = id;
    });
    expect(JSON.parse(result.out).taskId).toBe(started);
    identities.add(started!);
  }
  expect(identities.size).toBe(2);
  await expect(execute(['--json'], () => { throw Error('dispatched'); }, undefined, async () => {
    throw Error('evidence unavailable');
  })).rejects.toThrow('evidence unavailable');
});

function success(task: TaskSession) {
  const attempt = task.admit();
  expect(attempt).toBe(1);
  task.record(attempt!, requestRecord({ model: 'gpt-4o-mini', tokens: { in: 100, out: 10 } }), 'standard', 'Main', 'primary', 'openai', 0, 'gpt-4o-mini');
  return 0;
}

it('separates priced work from unreported and unpriced attempts without inventing a total', async () => {
  const mixed = (task: TaskSession) => {
    const quote = task.quote!('openai', 'gpt-5.4-mini', 'https://api.openai.com/v1/chat/completions', { messages: [] })!;
    const model = quote.rate.snapshot;
    task.record(task.admit(quote)!, pricedRequest(model, 100, 10), 'standard', 'Main', 'primary', 'openai', 0, model);
    task.record(task.admit(quote)!, requestRecord({ model, tokens: null }), 'standard', 'Main', 'primary', 'openai', 0, model);
    task.admit(quote);
    return 1;
  };
  const args = ['--max-usd', '3'];
  const json = JSON.parse((await execute([...args, '--json'], mixed)).out);
  expect(json).toMatchObject({ listPriceMicroUsd: null, dispatches: 3,
    budget: { accountedMicroUsd: 120, reservedMicroUsd: 1_752_000 },
    costCoverage: { pricedAttempts: 1, unknownAttempts: 2, knownListPriceMicroUsd: 120 } });
  expect((await execute(args, mixed)).out).toContain('estimated list price $0.000120 for 1/3 attempts');
});

it('keeps the unconfirmed maximum visible after a cap blocks another request', async () => {
  const run = (task: TaskSession) => {
    const quote = task.quote!('openai', 'gpt-5.4-mini', 'https://api.openai.com/v1/chat/completions', { messages: [] });
    expect(task.admit(quote)).toBe(1);
    expect(task.admit(quote)).toBeNull();
    return 1;
  };
  const args = ['--max-usd', '1'];
  const result = await execute(args, run);
  expect(result.out).toContain('reserved $0.876000');
  expect(result.out).toContain('remaining $0.124000');
  expect(result.out).toContain('Reserved amounts cover unconfirmed charges.');
  expect(result.out).toContain('Review the current files');
  const json = JSON.parse((await execute([...args, '--json'], run)).out);
  expect(json.costCoverage).toEqual({ pricedAttempts: 0, unknownAttempts: 1, knownListPriceMicroUsd: null });
  expect(json.budget).toMatchObject({ capMicroUsd: 1_000_000, accountedMicroUsd: 0, reservedMicroUsd: 876_000, remainingMicroUsd: 124_000 });
});

it('runs a trusted program with literal arguments, isolated keys and no command output in the receipt', async () => {
  const verify = 'console.log("private-fixture"); process.exit(process.argv[1] === "$HOME" && !process.env.OPENAI_API_KEY && !process.env.PHANTOM_AGENT_TOKEN ? 0 : 1)';
  const result = await execute(['--json', '--', process.execPath, '-e', verify, '$HOME'], success);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({ grade: 'pass', verdict: 'verified', checkExit: 0, routed: true, dispatches: 1, tokens: { in: 100, out: 10 }, steps: [{ target: 'standard', editFailures: 0 }] });
  const failed = await execute(['--json', '--', process.execPath, '-e', 'process.exit(7)'], success);
  expect(failed.code).toBe(1);
  expect(JSON.parse(failed.out)).toMatchObject({ grade: 'fail', checkExit: 7, agentExit: 0 });
  const missing = await execute(['--json', '--', 'missing-verifier-phantom'], success);
  expect(missing.code).toBe(2);
  expect(JSON.parse(missing.out)).toMatchObject({ grade: 'unknown', checkExit: null });
});

it('does not start a changed checker or accept an edit to any protected input', async () => {
  const dir = tmp();
  const checker = join(dir, 'private-check.mjs');
  const expected = join(dir, 'private-baseline.json');
  const marker = join(dir, 'ran');
  const args = ['--json', '--protect-check', checker, '--protect-check=' + expected, '--', process.execPath, checker];
  const replacement = 'import {writeFileSync} from "node:fs"; writeFileSync(' + JSON.stringify(marker) + ', "ran");';
  for (const mutation of ['checker', 'input', 'removed']) {
    writeFileSync(checker, mutation === 'checker' ? 'process.exit(1)' : replacement);
    writeFileSync(expected, 'private-fixture');
    const result = await execute(args, task => {
      if (mutation === 'checker') writeFileSync(checker, replacement);
      if (mutation === 'input') writeFileSync(expected, 'changed-fixture');
      if (mutation === 'removed') renameSync(expected, join(dir, 'previous'));
      return success(task);
    });
    expect(existsSync(marker)).toBe(false);
    expect(result.code).toBe(2);
    expect(result.out).not.toContain(dir);
    expect(result.out).not.toContain('private-baseline');
    expect(JSON.parse(result.out)).toMatchObject({ verdict: 'unknown', grade: 'unknown', checkExit: null,
      protectedCheck: { status: 'changed', files: 2, revision: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  }
});

it('rechecks the files on exit and keeps stable revisions across runs', async () => {
  const checker = join(tmp(), 'trusted test.mjs');
  const args = ['--json', '--protect-check', checker, '--', process.execPath, checker];
  writeFileSync(checker, 'process.exit(0)');
  const first = JSON.parse((await execute(args, success)).out);
  expect(first).toMatchObject({ grade: 'pass', verdict: 'verified', protectedCheck: { files: 1, status: 'unchanged' } });
  expect(JSON.parse((await execute(args, success)).out).protectedCheck).toEqual(first.protectedCheck);
  writeFileSync(checker, 'process.exit(1)');
  const failed = JSON.parse((await execute(args, success)).out);
  expect(failed.grade).toBe('fail');
  expect(failed.protectedCheck.revision).not.toBe(first.protectedCheck.revision);
  writeFileSync(checker, 'import {writeFileSync} from "node:fs"; writeFileSync(new URL(import.meta.url), "");');
  const changed = JSON.parse((await execute(args, success)).out);
  expect(changed).toMatchObject({ grade: 'unknown', verdict: 'unknown', checkExit: null, protectedCheck: { status: 'changed' } });
});

it('rejects unreadable or malformed protected checks before launching or exposing private file names', async () => {
  const dir = tmp();
  const checker = join(dir, 'private-check.mjs');
  const link = join(dir, 'private-link');
  symlinkSync(checker, link);
  const env = tenv();
  for (const file of [checker, dir, link]) {
    const result = await cli(['task', 'fix it', '--json', '--protect-check', file, '--', 'node', '--test'], env);
    expect(result.code).toBe(2);
    expect(result.error().code).toBe('task_check_unavailable');
    expect(result.err).not.toContain(file);
  }
  writeFileSync(checker, 'process.exit(0)');
  expect((await cli(['task', 'fix it', '--protect-check', link, '--', 'node', '--test'], env)).error().code).toBe('task_check_unavailable');
  for (const args of [['--protect-check', checker], ['--protect-check=', '--', 'node'],
    ['--protect-check', '--', 'node'], ['--protect-check', checker, '--protect-check', checker, '--', 'node']]) {
    expect((await cli(['task', 'fix it', ...args], env)).error().code).toBe('task_usage');
  }
});

it('separates checker evidence from missing routing, failed agent and absent usage', async () => {
  const ok = ['--json', '--', process.execPath, '-e', 'process.exit(0)'];
  const unobserved = await execute(ok, () => 0);
  expect(unobserved.code).toBe(2);
  expect(JSON.parse(unobserved.out)).toMatchObject({ grade: 'pass', verdict: 'unknown', routed: false, listPriceMicroUsd: null });
  const failedAgent = await execute(ok, task => {
    success(task);
    task.record(task.admit()!, requestRecord({ tokens: null, reason: 'router:override' }), 'frontier', 'Agent 1', undefined, 'fixture', 2);
    return 7;
  });
  expect(failedAgent.code).toBe(2);
  expect(JSON.parse(failedAgent.out)).toMatchObject({ grade: 'pass', verdict: 'unknown', agentExit: 7, listPriceMicroUsd: null });
});

it('stops at a shared attempt limit and cannot start verification or another dispatch', async () => {
  const result = await execute(['--max-requests=1', '--', process.execPath, '-e', 'process.exit(0)'], task => {
    success(task);
    expect(task.admit()).toBeNull();
    expect(task.admit()).toBeNull();
    return 1;
  });
  expect(result.code).toBe(2);
  expect(result.out).toContain('request limit');
  expect(result.out).toContain('check unavailable');
});

it('isolates the observer and kills an overlong agent before starting the verifier', async () => {
  const result = await execute(['--timeout-seconds', '1', '--json', '--', process.execPath, '--version'], async task => {
    return task.start(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {});
  });
  expect(result.code).toBe(2);
  expect(JSON.parse(result.out)).toMatchObject({ limit: 'time', checkExit: null, grade: 'unknown' });
});

it('checks elapsed time before a new attempt even when the timer callback has not run', async () => {
  const result = await execute(['--timeout-seconds=1', '--json'], task => {
    success(task);
    const now = performance.now() + 1100;
    const delayed = vi.spyOn(performance, 'now').mockReturnValue(now);
    try {
      expect(task.admit()).toBeNull();
    } finally {
      delayed.mockRestore();
    }
    return 0;
  });
  expect(result.code).toBe(2);
  expect(JSON.parse(result.out)).toMatchObject({ dispatches: 1, grade: 'unknown', limit: 'time' });
});

it('counts verification time against the task deadline even when the agent already succeeded', async () => {
  const checker = join(tmp(), 'slow.mjs');
  writeFileSync(checker, 'setTimeout(() => process.exit(0), 8000)');
  const result = await execute(['--json', '--timeout-seconds', '1', '--protect-check', checker, '--', process.execPath, checker], success);
  expect(result.code).toBe(2);
  expect(JSON.parse(result.out)).toMatchObject({ dispatches: 1, grade: 'unknown', checkExit: null, limit: 'time' });
});

it.each([
  ['glm-5.4', 'matched', 'glm-5.4'],
  ['glm-4.6', 'different', 'requested glm-5.4 · served glm-4.6'],
  ['private-fixture', 'different', 'requested glm-5.4 · provider reported a different model'],
  [undefined, 'unknown', 'requested glm-5.4 · served model unknown'],
  [null, 'conflicting', 'requested glm-5.4 · conflicting model IDs'],
] as const)('shows model evidence in both receipt formats for %s', async (observed, evidence, label) => {
  const launch = (task: TaskSession) => {
    task.record(task.admit()!, requestRecord(), 'standard', 'Main', 'primary', 'zai', 0, observed);
    return 0;
  };
  const check = ['--', process.execPath, '-e', 'process.exit(0)'];
  const text = await execute(check, launch);
  expect(text.code).toBe(0);
  expect(text.out).toContain('Standard  ' + label + '  ·');
  const report = JSON.parse((await execute(['--json', ...check], launch)).out);
  expect(report).toMatchObject({ grade: 'pass', steps: [{ model: 'glm-5.4', modelEvidence: evidence }] });
  if (evidence !== 'matched') expect(report.listPriceMicroUsd).toBeNull();
});

it('explains overrides and actual fallback without assuming the check was run', async () => {
  const result = await execute([], task => {
    task.record(task.admit()!, requestRecord({ reason: 'router:override', outcome: 'upstream-error' }), 'frontier', 'Main', 'primary', 'fixture', 2);
    return 0;
  }, '/no-path');
  expect(result.out).toContain('2 failed edits');
  expect(result.out).toContain('fallback from standard');
  expect(result.out).toContain('upstream-error');
  expect(result.out).toContain('no check supplied');
  expect(result.out).toContain('comparison unavailable');
  expect(result.code).toBe(2);
});
