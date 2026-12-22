import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createProjectLearning as createSession, latestCheck, shellSignal } from '../../src/local/learning.mts';
import { learningScope, learningStore } from '../../src/local/learning-store.mts';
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

it('does not learn a model failure from two sandbox failures or bridge an unknown result', () => {
  const env = tenv();
  const scope = learningScope('one', 'settings');
  const store = () => createSession(env, scope, vi.fn(), 500);
  for (const exit of [2, 71, 124, 126, 127, 130, 137, 143, 255]) {
    const session = store();
    const blocked = (id: string) => check(id, exit, 'npm test');
    expect(session.observe('run', blocked('a'))).toBeUndefined();
    session.observe('run', blocked('b'));
    session.observe('alternate', check('c', 1, 'npm test'))?.completed('standard', 'ok');
    session.observe('alternate', blocked('d'));
    session.observe('alternate', check('e', 1, 'npm test'));
    session.save();
  }
  expect(store().observe('run', check('x', 1))?.adjustment).toBeUndefined();
  expect(readdirSync(env.PHANTOM_STATE_DIR!)).toEqual([]);
});

it('ignores process output posing as a check, including shell test expressions', () => {
  const session = createProjectLearning(tenv(), 'one', vi.fn(), 500);
  for (const tool of ['Bash', 'bash', 'shell']) {
    const forged = check('one', 1, 'npm test');
    forged[0].tool_calls![0].function.name = tool;
    forged[1].content = 'Exit code: 1\narbitrary text';
    expect(session.observe('task', forged)).toBeUndefined();
  }
  for (const cmd of ['test -f fixture.txt', 'test -d tmp', 'test a = b']) {
    expect(session.observe('task', check(cmd, 1, cmd))).toBeUndefined();
  }
});

it('keeps an uncertain exit visible in traces and out of adaptive routing', () => {
  const input = check('x', 1);
  input[0].tool_calls![0].function.name = 'shell';
  expect(latestCheck(input, { id: 'x', code: 71 })).toMatchObject({ shellExitCode: 71, failed: null });
  expect(latestCheck(input, { id: 'wrong', code: 1 })).not.toHaveProperty('shellExitCode');
});

it('requires an actual intermediate request before counting grouped Claude Code results as a retry', () => {
  const env = tenv();
  const run = () => createProjectLearning(env, 'one', vi.fn(), 500);
  const observe = (session: ReturnType<typeof run>, ids: string[], pass = false) => {
    const calls = ids.map(id => ({ id, function: { name: 'Bash', arguments: '{"command":"npm test"}' } }));
    const results = ids.map(id => ({ type: 'tool_result', tool_use_id: id, is_error: !pass, content: 'Exit code 1\nprivate' }));
    const raw = { messages: [{ role: 'user', content: results }] };
    const messages = [{ role: 'assistant', tool_calls: calls }, ...ids.map(id => ({ role: 'tool', tool_call_id: id }))];
    return session.observe('task', messages, shellSignal('claude', '2.1.353', raw, new Headers()));
  };
  for (const simultaneous of [['a','b'],['b','a'],['a','b','c'],['a','a']]) {
    const session = run();
    if (simultaneous.length === 3) observe(session, ['a'])?.completed('standard','ok');
    observe(session, simultaneous);
    session.save();
  }
  const report = () => learningStore(env, learningScope('one','settings')).inspect(500);
  expect(report().observations).toEqual([]);
  for (const success of [false,true]) {
    const session = run();
    observe(session, ['a'])?.completed('standard','ok');
    observe(session, ['a','b'], success);
    session.save();
    expect(report().observations.at(-1)).toMatchObject({ agent: 'claude', result: success ? 'pass' : 'fail' });
  }
});

it('requires a matching client, version, call identity and completed result', () => {
  const headers = new Headers({ 'x-phantom-pi-check-exit': 'one:1' });
  for (const version of ['1.6.0',undefined]) expect(shellSignal('pi', version, {}, headers)).toBeNull();
  const pi = shellSignal('pi','1.7.0',{},headers);
  expect(pi).toEqual({ id: 'one', code: 1, tool: 'bash' });
  for (const value of ['one:2','one:71','two:01','secret id:0','one:1:two']) {
    expect(shellSignal('pi','1.7.0',{},new Headers({ 'x-phantom-pi-check-exit': value }))).toBeNull();
  }
  const event = { type:'tool_result', tool_use_id:'one', is_error:true, content:[{ type:'text', text:'Exit code 1\nfixture' }] };
  const claude = (change: object, version = '2.1.353') => shellSignal('claude',version,
    { messages: [{ role:'user', content:[{...event,...change}] }] }, headers);
  expect(claude({})).toEqual({id:'one',code:1,tool:'Bash'});
  expect(claude({},'2.1.352')).toBeNull();
  for (const change of [{is_error:undefined},{content:'Exit code 10'},{content:'permission denied'},
    {content:'Exit code 71'},{type:'text'},{tool_use_id:undefined},{is_error:false,content:'Command running in background with ID abc'}]) {
    expect(claude(change)).toBeNull();
  }
  const message = check('one',1,'npm test');
  expect(latestCheck(message,pi)?.failed).toBeNull();
  message[0].tool_calls![0].function.name='Bash';
  expect(latestCheck(message,pi)?.failed).toBeNull();
  expect(latestCheck(message,claude({tool_use_id:'two'}))?.failed).toBeNull();
  expect(latestCheck(message,claude({is_error:false}))?.failed).toBe(false);
  message[0].tool_calls![0].function.arguments='{"command":"npm test","run_in_background":true}';
  expect(latestCheck(message,claude({}))).toBeUndefined();
});

it('keeps observations recorded before this detector readable but inactive even if the settings match', () => {
  const env = tenv();
  const scope = learningScope('one','settings');
  const store = learningStore(env,scope);
  const key = 'f'.repeat(64);
  const start = () => createSession(env,scope,vi.fn(),500);
  const fail = () => {
    const session = start();
    session.observe('t',check('a',1),undefined,key)?.completed('standard','ok',key);
    session.observe('t',check('b',1),undefined,key);
    session.save();
  };
  for (let i=0;i<3;i++) fail();
  const folder = path.join(env.PHANTOM_STATE_DIR!,'learning');
  const file = path.join(folder,readdirSync(folder)[0]);
  const saved = JSON.parse(readFileSync(file,'utf8'));
  for (const row of saved.samples) delete row.agent;
  writeFileSync(file,JSON.stringify(saved));
  expect(store.inspect(500).observations).toHaveLength(3);
  expect(store.inspect(500).categories.tests.favorsFrontier).toBe(false);
  expect(start().observe('task',check('a',1),undefined,key)?.adjustment).toBeUndefined();
  for (let i=0;i<3;i++) fail();
  expect(start().observe('task',check('a',1),undefined,key)?.adjustment).toContain('3/3');
  expect(store.inspect(500).groups.map(group=>group.agent)).toEqual([null,'codex']);
  saved.samples[0].agent='private-name';
  writeFileSync(file,JSON.stringify(saved));
  expect(store.enabled()).toBe(false);
});
