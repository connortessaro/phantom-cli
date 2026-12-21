import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { taskCommand } from '../../src/agents/task.mts';
import { requestRecord } from '../helpers/request-record.ts';
import { cli, cleanDirs, tenv, tmp } from '../helpers/env.ts';

afterEach(() => {
  vi.restoreAllMocks();
  cleanDirs();
});

function project() {
  const env = tenv({ PATH: process.env.PATH });
  const root = realpathSync(tmp());
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const file = join(root, 'result.txt');
  const folder = join(env.PHANTOM_STATE_DIR!, 'reviews');
  const review = (taskId: string, ...args: string[]) => cli(['task', '--review', taskId, ...args], env);
  async function execute(args: string[], exit = 0) {
    let out = '';
    const code = await taskCommand({
      env, argv: ['task', 'private task', ...args], flags: {}, subcommand: undefined, table: false, baseUrl: undefined,
      io: { stdout: text => { out += text; }, stderr: () => {} },
    }, async ({ task, argv }) => {
      expect(argv).toEqual(['opencode', '--', 'run', 'private task']);
      writeFileSync(file, 'private answer');
      task!.record(task!.admit()!, requestRecord({ model: 'gpt-4o-mini' }), 'standard', 'Main', 'primary', 'openai', 0, 'gpt-4o-mini');
      return exit;
    });
    return { code, out };
  }
  async function run(...args: string[]) {
    const { code, out } = await execute(['--review-file', 'result.txt', '--json', ...args]);
    expect(out).not.toMatch(/private task|private answer|result\.txt/);
    const receipt = JSON.parse(out);
    return { code, receipt, path: join(folder, receipt.taskId + '.json'), act: (...args: string[]) => review(receipt.taskId, ...args) };
  }
  return { env, root, file, folder, review, execute, run };
}

it('keeps a personal acceptance separate from a missing check and writes no prompts or file contents', async () => {
  const { run, folder, root } = project();
  const { code, receipt, path, act } = await run();
  expect(code).toBe(2);
  expect(receipt).toMatchObject({ grade: 'unknown', verdict: 'unknown', review: { state: 'pending', files: 1 } });
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const record = readFileSync(path, 'utf8');
  expect(record).not.toContain(root);
  expect(record).not.toMatch(/private task|private answer/);
  expect((await act('--table')).out).toContain('result.txt');
  const accepted = await act('accept', '--json');
  expect(accepted.code).toBe(0);
  expect(accepted.json()).toEqual({ taskId: receipt.taskId, gradeAtRun: 'unknown', state: 'accepted', files: 1 });
  const saved = statSync(path, { bigint: true });
  expect((await act('accept', '--json')).out).toBe(accepted.out);
  expect(statSync(path, { bigint: true }).ino).toBe(saved.ino);
  expect((await act('reject')).error().code).toBe('review_conflict');
  expect((await act('--json')).out).toBe(accepted.out);
});

it('allows both directions of disagreement with a check', async () => {
  const { run } = project();
  for (const [status, grade, action, state] of [[0, 'pass', 'reject', 'rejected'], [1, 'fail', 'accept', 'accepted']] as const) {
    const { code, receipt, act } = await run('--', process.execPath, '-e', 'process.exit(' + status + ')');
    expect(code).toBe(status);
    expect(receipt.grade).toBe(grade);
    expect((await act(action, '--json')).json()).toMatchObject({ gradeAtRun: grade, state });
  }
});

it('keeps a review tied to every named result and permanently withdraws a stale decision', async () => {
  const { run, root } = project();
  const other = join(root, 'details.md');
  writeFileSync(other, 'v1');
  const { receipt, act, path } = await run('--review-file=details.md');
  expect(receipt.review).toEqual({ state: 'pending', files: 2 });
  expect((await act('accept')).code).toBe(0);
  writeFileSync(other, 'v2');
  for (const action of [[], ['accept'], ['reject']]) {
    const stale = await act(...action, '--json');
    expect(stale.code).toBe(2);
    expect(stale.json()).toMatchObject({ state: 'stale' });
    expect(stale.out).not.toContain('accepted');
  }
  const withdrawn = await act('withdraw', '--json');
  expect(withdrawn.json()).toMatchObject({ state: 'withdrawn', files: 0 });
  expect((await act('withdraw', '--json')).out).toBe(withdrawn.out);
  expect(readFileSync(path, 'utf8')).not.toMatch(/result\.txt|details\.md|revision/);
  expect((await act('accept')).error().code).toBe('review_conflict');
});

it('does not create a review by default or grant one after a failed launch or changed output', async () => {
  const { execute, folder, run, file } = project();
  const ordinary = await execute(['--json']);
  expect(JSON.parse(ordinary.out)).not.toHaveProperty('review');
  expect(existsSync(folder)).toBe(false);
  const failed = await execute(['--review-file=result.txt'], 1);
  expect(failed.out).toContain('Review unavailable');
  expect(failed.out).not.toContain('Review pending');
  const { receipt } = await run('--', process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1],"changed")', file);
  expect(receipt.review.state).toBe('unavailable');
  expect((await run('--review-file', 'missing')).receipt.review.state).toBe('unavailable');
  expect(existsSync(folder)).toBe(false);
  expect((await execute(['--review-file=result.txt'])).out).toMatch(/Review pending .*phantom task --review [a-f0-9-]{36}/);
});

it('rejects ambiguous requests, escapes and links before agent launch', async () => {
  const { root, file, env } = project();
  const link = join(root, 'linked');
  symlinkSync(tmp(), link);
  for (const name of ['', '..', '.', 'a/../b', file, 'dir//out', 'linked/note', 'line\nbreak', 'sk-phantom-fixture', '--bad-name']) {
    expect((await cli(['task', 'write', '--review-file=' + name], env)).error().code).toBe('review_files');
  }
  expect((await cli(['task', 'write', '--review-file', '--'], env)).error().code).toBe('task_usage');
  for (const args of [[], ['name', '--review-file=name']]) {
    expect((await cli(['task', 'write', '--review-file', ...args], env)).error().code).toBe('review_files');
  }
  const id = '4ed43182-ae11-40d0-ab0c-5b374a858bba';
  for (const args of [[], ['../a'], [id, 'bad'], [id, 'accept', 'reject'], [id, '--table', '--json'], [id, '--', 'echo']]) {
    expect((await cli(['task', '--review', ...args], env)).error().code).toBe('task_usage');
  }
  expect((await cli(['task', '--review', id], env)).error().code).toBe('review_unavailable');
});

it('refuses a relocated review, an agent process, a malformed record or an untrusted folder', async () => {
  const { run, folder, env, root } = project();
  const { path, act } = await run();
  vi.spyOn(process, 'cwd').mockReturnValue(realpathSync(tmp()));
  expect((await act('accept')).error().code).toBe('review_unavailable');
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  env.PHANTOM_AGENT_TOKEN = 'test-agent';
  expect((await act('accept')).error().code).toBe('review_agent');
  delete env.PHANTOM_AGENT_TOKEN;
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  for (const row of [null, { ...saved, state: 'made up' }, { ...saved, files: ['../../escape'] }, { ...saved, revision: '?' }]) {
    writeFileSync(path, JSON.stringify(row));
    expect((await act('accept')).error().code).toBe('review_unavailable');
  }
  renameSync(folder, folder + '-old');
  symlinkSync(folder + '-old', folder);
  expect((await run()).receipt.review.state).toBe('unavailable');
  expect((await act()).error().code).toBe('review_unavailable');
});

it('detects replaced files, even with identical bytes, and never follows a replacement directory link', async () => {
  const { run, file, root } = project();
  const dir = join(root, 'notes');
  mkdirSync(dir);
  writeFileSync(join(dir, 'other'), 'v1');
  const { act } = await run('--review-file', 'notes/other');
  renameSync(file, file + '.old');
  writeFileSync(file, 'private answer');
  expect((await act('accept')).out).toContain('Review stale');
  const fresh = await run('--review-file', 'notes/other');
  renameSync(dir, dir + '.old');
  symlinkSync(dir + '.old', dir);
  expect((await fresh.act('accept')).out).toContain('Review stale');
  expect((await fresh.act('withdraw')).out).toContain('Review withdrawn');
});

it('serializes opposing decisions, leaving one stable record', async () => {
  const { run } = project();
  const { act } = await run();
  const attempts = await Promise.all([act('reject', '--json'), act('accept', '--json')]);
  expect(attempts.filter(result => result.code === 0)).toHaveLength(1);
  const winner = attempts.find(result => result.code === 0)!;
  expect((await act('--json')).out).toBe(winner.out);
  expect(attempts.find(result => result.code !== 0)!.code).toBe(2);
});
