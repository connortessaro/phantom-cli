import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createProjectLearning } from '../../src/local/learning.mts';
import { cleanDirs, tenv } from '../helpers/env.ts';

afterEach(cleanDirs);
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
    expect(run.observe('task', failed)).toBeUndefined();
    run.completed('task', 'standard', 'ok');
    run.observe('task', [...failed, ...check('b', 1)]);
    run.observe('task', [...failed, ...check('b', 1)]);
    run.save();
    run.save();
    if (i < 2) expect(start().observe('task', failed)).toBeUndefined();
  }
  expect(start().observe('next', failed)).toContain('tests');
  expect(start('other').observe('task', failed)).toBeUndefined();
  expect(start().observe('task', check('a', 1, 'pnpm build'))).toBeUndefined();
  expect(start().observe('task', check('a', 0))).toBeUndefined();
  expect(start('project', 31 * 86400000).observe('task', failed)).toBeUndefined();
  const dir = path.join(env.PHANTOM_STATE_DIR!, 'learning');
  for (const file of readdirSync(dir)) expect(readFileSync(path.join(dir, file), 'utf8')).not.toMatch(/private|task|project|pnpm/);
});

it('ignores cancelled calls, switches, unrelated commands, arbitrary error text and other tasks', () => {
  const env = tenv();
  for (let i = 0; i < 4; i++) {
    const run = createProjectLearning(env, 'project', vi.fn());
    for (const key of ['cancel', 'switch', 'unrelated', 'separate', 'pass']) {
      run.observe(key, check('1', 1));
      run.completed(key, 'standard', key === 'cancel' ? 'client-closed' : 'ok');
      if (key === 'switch') run.completed(key, 'frontier', 'ok');
      run.observe(key === 'separate' ? 'other' : key, check('2', key === 'pass' ? 0 : 1, key === 'unrelated' ? 'pnpm test other' : undefined));
    }
    expect(run.observe(null, check('3', 1))).toBeUndefined();
    expect(run.observe('other', [{role: 'tool', content: 'failure'}])).toBeUndefined();
    run.save();
  }
  expect(createProjectLearning(env, 'project', vi.fn()).observe('task', check('1', 1))).toBeUndefined();
});

it('discards unusable and malformed check results without changing the saved preset', () => {
  const env = tenv();
  const run = createProjectLearning(env, 'project', vi.fn());
  for (const cmd of ['pnpm typecheck', 'cargo build', 'npm run lint', 'cmd', 'pnpm test && echo 1']) {
    expect(run.observe('task', check('a', 1, cmd))).toBeUndefined();
    run.completed('task', 'standard', 'ok');
    run.observe('task', check('b', 0, cmd));
  }
  const malformed = check('a', 1);
  malformed[0].tool_calls![0].function.arguments = '{';
  expect(run.observe('task', malformed)).toBeUndefined();
  const text = check('a', 1);
  text[1].content = 'Exit code: 0\nTests failed: 0';
  expect(run.observe('task', text)).toBeUndefined();
  run.save();
  const dir = path.join(env.PHANTOM_STATE_DIR!, 'learning');
  const file = path.join(dir, readdirSync(dir)[0]);
  const warn = vi.fn();
  writeFileSync(file, '{');
  expect(createProjectLearning(env, 'project', warn).observe('task', check('a', 1))).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  expect(readFileSync(file, 'utf8')).toBe('{');
});
