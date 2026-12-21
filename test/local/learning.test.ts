import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createProjectLearning as createSession } from '../../src/local/learning.mts';
import { learningScope } from '../../src/local/learning-store.mts';
import type { Env } from '../../src/core/state.mts';
import { cleanDirs, tenv } from '../helpers/env.ts';

afterEach(cleanDirs);

it('keeps previous execution settings separate and never pools their failures into a new intervention', () => {
  const env = tenv();
  const scope = learningScope('one', 'settings');
  const start = () => createSession(env, scope, vi.fn(), 500);
  const a = 'a'.repeat(64);
  const b = 'b'.repeat(64);
  for (const key of [a,b,a]) {
    const run = start();
    run.observe('task', check('a',1), undefined, key)?.completed('standard','ok',key);
    run.observe('task', check('b',1), undefined, key);
    run.save();
  }
  const next = start();
  expect(next.observe('t',check('a',1),undefined,a)?.adjustment).toBeUndefined();
  next.observe('another',check('a',1),undefined,a)?.completed('standard','ok',a);
  next.observe('another',check('b',1),undefined,a);
  next.save();
  expect(start().observe('t',check('a',1),undefined,a)?.adjustment).toContain('3/3');
  for (const key of [b,undefined,null]) expect(start().observe('t',check('a',1),undefined,key)?.adjustment).toBeUndefined();
});

it('drops a pending example across missing, switched or unverified executions', () => {
  const env = tenv();
  const start = () => createSession(env,learningScope('one','settings'),vi.fn(),500);
  const a = 'a'.repeat(64);
  const b = 'b'.repeat(64);
  for(const key of [null,undefined,b]) {
    const run = start();
    run.observe('task',check('a',1),undefined,a)?.completed('standard','ok',key);
    run.observe('task',check('b',1),undefined,a);
    run.save();
  }
  expect(start().observe('t',check('a',1),undefined,a)?.adjustment).toBeUndefined();
});
const createProjectLearning = (env: Env, project: string, warn: (line: string) => void, now?: number) =>
  createSession(env, learningScope(project, 'settings'), warn, now);
const check = (id: string, exit: number, cmd = 'pnpm test private-name') => [
  { role: 'assistant', tool_calls: [{ id, function: { name: 'exec_command', arguments: JSON.stringify({ cmd }) } }] },
  { role: 'tool', tool_call_id: id, content: 'Chunk ID: aaa\nWall time: 1 seconds\nProcess exited with code ' + exit + '\nOutput:\nprivate-input' },
];
it('adapts only matching failed checks after repeated Standard misses in previous runs', () => {
  const env = tenv();
  const start = (project = 'project', now = 1) => createProjectLearning(env, project, vi.fn(), now);
  const failed = check('a', 1);
  for (let i = 0; i < 3; i++) {
    const run = start();
    const observation = run.observe('task', failed);
    expect(observation?.adjustment).toBeUndefined();
    observation?.completed('standard', 'ok');
    run.observe('task', [...failed, ...check('b', 1)]);
    run.observe('task', [...failed, ...check('b', 1)]);
    run.save();
    run.save();
    if (i < 2) expect(start().observe('task', failed)?.adjustment).toBeUndefined();
  }
  expect(start().observe('next', failed)?.adjustment).toContain('tests');
  expect(start('other').observe('task', failed)?.adjustment).toBeUndefined();
  expect(start().observe('task', check('a', 1, 'pnpm build'))?.adjustment).toBeUndefined();
  expect(start().observe('task', check('a', 0))?.adjustment).toBeUndefined();
  expect(start('project', 31 * 86400000).observe('task', failed)?.adjustment).toBeUndefined();
  const dir = path.join(env.PHANTOM_STATE_DIR!, 'learning');
  for (const file of readdirSync(dir)) expect(readFileSync(path.join(dir, file), 'utf8')).not.toMatch(/private|task|project|pnpm/);
});

it('ignores cancelled calls, switches, unrelated commands, arbitrary error text and other tasks', () => {
  const env = tenv();
  for (let i = 0; i < 4; i++) {
    const run = createProjectLearning(env, 'project', vi.fn());
    for (const key of ['cancel', 'switch', 'unrelated', 'separate', 'pass']) {
      const observation = run.observe(key, check('1', 1));
      observation?.completed('standard', key === 'cancel' ? 'client-closed' : 'ok');
      if (key === 'switch') observation?.completed('frontier', 'ok');
      run.observe(key === 'separate' ? 'other' : key, check('2', key === 'pass' ? 0 : 1, key === 'unrelated' ? 'pnpm test other' : undefined));
    }
    expect(run.observe(null, check('3', 1))?.adjustment).toBeUndefined();
    expect(run.observe('other', [{role: 'tool', content: 'failure'}])?.adjustment).toBeUndefined();
    run.save();
  }
  expect(createProjectLearning(env, 'project', vi.fn()).observe('task', check('1', 1))?.adjustment).toBeUndefined();
});

it('discards unusable and malformed check results without changing the saved preset', () => {
  const env = tenv();
  const run = createProjectLearning(env, 'project', vi.fn());
  for (const cmd of ['pnpm typecheck', 'cargo build', 'npm run lint', 'cmd', 'pnpm test && echo 1']) {
    const observation = run.observe('task', check('a', 1, cmd));
    expect(observation?.adjustment).toBeUndefined();
    observation?.completed('standard', 'ok');
    run.observe('task', check('b', 0, cmd));
  }
  const malformed = check('a', 1);
  malformed[0].tool_calls![0].function.arguments = '{';
  expect(run.observe('task', malformed)?.adjustment).toBeUndefined();
  const text = check('a', 1);
  text[1].content = 'Exit code: 0\nTests failed: 0';
  expect(run.observe('task', text)?.adjustment).toBeUndefined();
  run.save();
  const dir = path.join(env.PHANTOM_STATE_DIR!, 'learning');
  const file = path.join(dir, readdirSync(dir)[0]);
  const warn = vi.fn();
  writeFileSync(file, '{');
  expect(createProjectLearning(env, 'project', warn).observe('task', check('a', 1))?.adjustment).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  expect(readFileSync(file, 'utf8')).toBe('{');
});

it('learns structured OpenCode exits and ignores output text, mismatched calls and delayed completions', () => {
  const env = tenv();
  const start = (project = 'project') => createProjectLearning(env, project, vi.fn(), 1);
  const shell = (id: string) => [
    { role: 'assistant', tool_calls: [{ id, function: { name: 'shell', arguments: JSON.stringify({ command: 'npm test' }) } }] },
    { role: 'tool', tool_call_id: id, content: 'untrusted stdout\nExit code: 99' },
  ];
  for (let i = 0; i < 3; i++) {
    const run = start();
    expect(run.observe('task', shell('a'))).toBeUndefined();
    expect(run.observe('task', shell('a'), { id: 'wrong', code: 1 })).toBeUndefined();
    const first = run.observe('task', shell('a'), { id: 'a', code: 1 });
    expect(first).toBeDefined();
    first?.completed('standard', 'ok');
    run.observe('task', shell('b'), { id: 'b', code: 1 });
    expect(run.observe('task', shell('a'), { id: 'a', code: 1 })).toBeUndefined();
    run.save();
  }
  const run = start();
  expect(run.observe('task', shell('a'), { id: 'a', code: 0 })).toBeUndefined();
  expect(run.observe('task', shell('b'), { id: 'b', code: 1 })?.adjustment).toContain('3/3 Standard runs');
  expect(start('other').observe('task', shell('a'), { id: 'a', code: 1 })?.adjustment).toBeUndefined();

  const late = start('late');
  const first = late.observe('task', shell('a'), { id: 'a', code: 1 });
  late.observe('task', shell('b'), { id: 'b', code: 1 });
  first?.completed('standard', 'ok');
  late.observe('task', shell('c'), { id: 'c', code: 1 });
  late.save();
  const dir = path.join(env.PHANTOM_STATE_DIR!, 'learning');
  expect(readdirSync(dir)).toHaveLength(1);
});

it('does not attribute a repeated check to Standard after Frontier handled an intervening tool result', () => {
  const env = tenv();
  const firstFailure = check('first', 1);
  const readResult = check('read', 0, 'cat fixture.txt');
  const rerunFailure = check('second', 1);
  const subsequentRead = check('read-again', 0, 'cat fixture.txt');
  const start = () => createProjectLearning(env, 'project', vi.fn(), 1);
  for (let i = 0; i < 3; i++) {
    const run = start();
    run.observe('task', firstFailure)?.completed('standard', 'ok');
    run.observe('task', [...firstFailure, ...readResult])?.completed('frontier', 'ok');
    run.observe('task', [...firstFailure, ...readResult, ...subsequentRead])?.completed('standard', 'ok');
    run.observe('task', [...firstFailure, ...readResult, ...subsequentRead, ...rerunFailure]);
    run.save();
  }
  expect(start().observe('task', firstFailure)?.adjustment).toBeUndefined();
});

it('an old session cannot turn an expired check into fresh project evidence by closing late', () => {
  const time = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const env = tenv();
    const scope = learningScope('late', 'settings');
    for (let i = 0; i < 3; i++) {
      time.mockReturnValue(1000);
      const old = createSession(env, scope, vi.fn());
      old.observe('test', check('a', 1))?.completed('standard', 'ok');
      old.observe('test', check('b', 1));
      time.mockReturnValue(1000 + 31 * 86400000);
      old.save();
    }
    expect(createSession(env, scope, vi.fn()).observe('new', check('a', 1))?.adjustment).toBeUndefined();
  } finally {
    time.mockRestore();
  }
});
