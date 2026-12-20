import { afterEach, expect, it } from 'vitest';
import { taskCommand, type TaskSession } from '../../src/agents/task.mts';
import { requestRecord } from '../helpers/request-record.ts';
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
    const env = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'fixture/auto', plugins: [] }) };
    return task.start(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], env, tmp());
  });
  expect(result.code).toBe(2);
  expect(JSON.parse(result.out)).toMatchObject({ limit: 'time', checkExit: null, grade: 'unknown' });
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
