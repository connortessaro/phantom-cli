import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { approveConnection, reviewConnection } from '../../src/bridge/connection.mts';
import { createProjectLearning } from '../../src/local/learning.mts';
import { learningScope } from '../../src/local/learning-store.mts';
import { cli, cleanDirs, tmp, tenv } from '../helpers/env.ts';
import { plansEnv } from '../workspace/helpers.ts';

afterEach(() => {
  vi.restoreAllMocks();
  cleanDirs();
});

function setup() {
  const env = plansEnv();
  const root = realpathSync(tmp());
  mkdirSync(path.join(root, '.git'));
  mkdirSync(path.join(root, 'src'));
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
  const review = reviewConnection(env, 'codex', true);
  approveConnection(env, review);
  const scope = learningScope(root, review.fingerprint);
  const open = () => createProjectLearning(env, scope, vi.fn());
  const run = (...args: string[]) => cli(['learning', ...args, '--json'], env);
  return { env, root, cwd, scope, open, run };
}

function check(id: string, exit: number) {
  return [
    { role: 'assistant', tool_calls: [{ id, function: { name: 'exec_command', arguments: JSON.stringify({ cmd: 'pnpm test private-input' }) } }] },
    { role: 'tool', tool_call_id: id, content: 'Exit code: ' + exit + '\n' + 'private-output' },
  ];
}

function miss(session: ReturnType<typeof createProjectLearning>, conditions?: string) {
  session.observe('private-task', check('a', 1), undefined, conditions)?.completed('standard', 'ok', conditions);
  session.observe('private-task', check('b', 1), undefined, conditions);
  return session;
}

it('shows only evidence for this project and policy, and revises an observation without duplicating it', async () => {
  const { env, open, run, root, cwd } = setup();
  for (let n = 0; n < 3; n++) miss(open()).save();
  cwd.mockReturnValue(path.join(root, 'src'));
  const shown = await run();
  expect(shown.code).toBe(0);
  expect(shown.json().categories.tests).toMatchObject({ recent: 3, failedAgain: 3, favorsFrontier: true });
  expect(shown.json().observations).toHaveLength(3);
  expect(shown.json().eligibleAgents).toContain('codex');
  expect(shown.out).not.toMatch(/private-|pnpm|\/Users\/|test private|exec_command/);
  const id = shown.json().observations[0].id;
  const before = miss(open());
  expect((await run('correct', id, 'pass')).code).not.toBe(0);
  for (let i = 0; i < 2; i++) {
    const updated = await run('correct', id, 'pass', '--confirm');
    expect(updated.json().categories.tests).toMatchObject({ recent: 3, failedAgain: 2, favorsFrontier: false });
    expect(updated.json().observations[0]).toMatchObject({ id, result: 'pass', corrected: true });
  }
  expect(before.observe('other', check('first', 1))?.adjustment).toBeUndefined();
  before.save();
  expect((await run()).json().observations).toHaveLength(3);
  expect(open().observe('new', check('start', 1))?.adjustment).toBeUndefined();
  const human = await cli(['learning', '--table'], env);
  expect(human.out).toContain(id);
  expect(human.out).toContain('2/3');
  expect(human.out).not.toMatch(/private-|pnpm/);
  expect((await run('correct', id, 'fail', '--confirm')).json().categories.tests.favorsFrontier).toBe(true);
  expect((await run('forget', id, '--confirm')).json().observations).toHaveLength(2);
  expect((await run('correct', id, 'pass', '--confirm')).code).not.toBe(0);
});

it('a reset fences off old sessions and other model settings without affecting a sibling', async () => {
  const { env, root, open, run, scope } = setup();
  const other = learningScope(root, 'different-model');
  const sibling = learningScope(root + '-sibling', 'other');
  for (const key of [scope, other, sibling]) for (let i = 0; i < 3; i++) miss(createProjectLearning(env, key, vi.fn())).save();
  const old = miss(open());
  expect((await run('reset')).code).not.toBe(0);
  expect((await run()).json().observations).toHaveLength(3);
  for (let i = 0; i < 2; i++) expect((await run('reset', '--confirm')).json().observations).toEqual([]);
  old.save();
  old.save();
  expect((await run()).json().observations).toEqual([]);
  expect(old.observe('new', check('f', 1))?.adjustment).toBeUndefined();
  expect(createProjectLearning(env, other, vi.fn()).observe('new', check('f', 1))?.adjustment).toBeUndefined();
  expect(createProjectLearning(env, sibling, vi.fn()).observe('new', check('f', 1))?.adjustment).toContain('3/3');
  miss(open()).save();
  expect((await run()).json().observations).toHaveLength(1);
});

it('turning off persists for this project, does not grant consent and prevents a late save after re-enabling', async () => {
  const { env, open, run } = setup();
  miss(open()).save();
  const late = miss(open());
  for (let i = 0; i < 2; i++) expect((await run('off')).json().enabled).toBe(false);
  expect(reviewConnection(env, 'pi', true).adaptiveChecks).toBe(false);
  expect(open().observe('x', check('1', 1))).toBeUndefined();
  const noConsent = reviewConnection(env, 'pi', true);
  approveConnection(env, noConsent);
  for (let i = 0; i < 2; i++) expect((await run('on')).json().enabled).toBe(true);
  late.save();
  const status = (await run()).json();
  expect(status.observations).toHaveLength(1);
  expect(status.eligibleAgents).toEqual([]);
  const folder = path.join(env.PHANTOM_STATE_DIR!, 'learning');
  for (const file of readdirSync(folder)) expect(readFileSync(path.join(folder, file), 'utf8')).not.toMatch(/private-|pnpm|exec_command/);
});

it('keeps local controls available without configured models, and reports the reason learning is inactive', async () => {
  const env = tenv();
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unwanted network call'));
  for (const command of [['learning'], ['learning', 'off'], ['learning', 'on']]) {
    const response = await cli([...command, '--json'], env);
    expect(response.code).toBe(0);
    expect(response.json().eligibleAgents).toEqual([]);
    expect(response.json().reason).toContain(command[1] === 'off' ? 'off' : 'models');
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('respects temporary opt-out, shows observation ages and rejects ambiguous edits', async () => {
  const { env, open, run, scope } = setup();
  const clock = vi.spyOn(Date, 'now');
  const now = 90 * 86400000;
  for (const age of [86400000, 3600000, 60000, 0]) {
    clock.mockReturnValue(now - age);
    miss(open(), 'a'.repeat(64)).save();
  }
  const before = (await run()).json();
  const human = await cli(['learning', '--table'], env);
  expect(human.out).toContain('favors Frontier');
  expect(human.out).toContain('a'.repeat(12));
  for (const age of ['1d ago', '1h ago', '1m ago', 'just now']) expect(human.out).toContain(age);
  for (const args of [['off', '--confirm'], ['reset', '--confirm=no'], ['forget', '--confirm'],
    ['correct', before.observations[0].id, 'maybe', '--confirm'], ['reset', '--', '--confirm']]) {
    expect((await run(...args)).error().code).toBe('learning_usage');
  }
  expect((await run()).json()).toEqual(before);
  env.PHANTOM_LEARNING = '0';
  const optedOut = await run();
  expect(optedOut.json().reason).toContain('PHANTOM_LEARNING=0');
  expect(optedOut.json().eligibleAgents).toEqual([]);
  const folder = path.join(env.PHANTOM_STATE_DIR!, 'learning');
  const file = path.join(folder, 'p-' + scope.project + '.json');
  writeFileSync(file, '{private-input broken');
  const bad = await run();
  expect(bad.error().code).toBe('learning_unavailable');
  expect(bad.out + bad.err).not.toContain('private-input');
});
