import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { compareWorkspace, workspaceSnapshot } from '../../src/agents/task-changes.mts';
import { afterEach, expect, it } from 'vitest';
import { taskCommand } from '../../src/agents/task.mts';
import { cleanDirs, tenv, tmp } from '../helpers/env.ts';

afterEach(cleanDirs);

async function project(run: (git: (...args: string[]) => string) => Promise<void>) {
  const original = process.cwd();
  const env = tenv({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' });
  const git = (...args: string[]) => execFileSync('git', args, { env, encoding: 'utf8' });
  try {
    process.chdir(tmp());
    git('init', '-q');
    await run(git);
  } finally {
    process.chdir(original);
  }
}

async function task(change: () => void, json = true) {
  let output = '';
  await taskCommand({
    env: tenv({ PATH: process.env.PATH }), argv: ['task', 'fix', ...(json ? ['--json'] : [])],
    flags: {}, subcommand: undefined, table: false, baseUrl: undefined,
    io: { stdout: text => { output += text; }, stderr: () => {} },
  }, async () => {
    change();
    return 0;
  });
  return output;
}

it('notices a change confined to the index even when both versions are staged', () => project(async git => {
  const file = 'earlier-draft.txt';
  writeFileSync(file, 'first');
  git('add', file);
  writeFileSync(file, 'later');
  let finalIndex: Buffer | undefined;
  const result = await task(() => {
    git('add', file);
    finalIndex = readFileSync(join('.git', 'index'));
  });
  expect(JSON.parse(result)).toMatchObject({ changedPaths: 1, workspace: {
    state: 'observed', attribution: 'unknown', dirtyAtStart: 1, alreadyDirty: 1,
    final: { staged: 1, unstaged: 0, untracked: 0, noLongerListed: 0 },
  } });
  expect(result).not.toContain(file);
  expect(readFileSync(join('.git', 'index'))).toEqual(finalIndex);
  expect(git('show', ':' + file)).toBe('later');
}));

function commit(git: (...args: string[]) => string) {
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
}

it('counts simultaneous staged and unstaged edits once and excludes untouched drafts', () => project(async git => {
  for (const file of ['changed', 'untouched', 'removed', 'restored']) writeFileSync(file, 'base');
  git('add', '.');
  commit(git);
  writeFileSync('untouched', 'in index');
  git('add', 'untouched');
  writeFileSync('untouched', 'still drafting');
  writeFileSync('restored', 'to be undone');
  writeFileSync('changed', 'started');
  writeFileSync('draft', 'my old draft');
  writeFileSync('earlier', 'still here');
  const result = await task(() => {
    git('add', 'changed');
    writeFileSync('changed', 'new text');
    writeFileSync('restored', 'base');
    unlinkSync('removed');
    unlinkSync('draft');
    writeFileSync('private new file', 'new draft');
  });
  expect(JSON.parse(result)).toMatchObject({ changedPaths: 5, workspace: {
    state: 'observed', attribution: 'unknown', dirtyAtStart: 5, alreadyDirty: 3,
    final: { staged: 1, unstaged: 2, untracked: 1, noLongerListed: 2 },
  } });
  expect(result).not.toMatch(/private new file|earlier|untouched|restored|new text|draft/);
  expect(git('show', ':untouched')).toBe('in index');
  expect(readFileSync('untouched', 'utf8')).toBe('still drafting');
  expect(readFileSync('earlier', 'utf8')).toBe('still here');
}));

it('reports a staged deletion and an untracked replacement as one path', () => project(async git => {
  writeFileSync('keep', 'first');
  git('add', 'keep');
  commit(git);
  const result = await task(() => { git('rm', '-q', '--cached', 'keep'); });
  expect(JSON.parse(result)).toMatchObject({ changedPaths: 1, workspace: {
    final: { staged: 1, unstaged: 0, untracked: 1, noLongerListed: 0 },
  } });
  expect(readFileSync('keep', 'utf8')).toBe('first');
}));

it('keeps paths relative to a nested project and describes uncertain authorship at the terminal', () => project(async () => {
  mkdirSync('app');
  process.chdir('app');
  const file = 'other\nfile\t"α.txt';
  writeFileSync(file, 'draft');
  const result = await task(() => {
    writeFileSync('../sibling', 'outside');
    writeFileSync(file, 'concurrent edit');
    writeFileSync('a\u202eb\u001b.txt', 'new');
    writeFileSync('sk-phantom-syntheticmaskedstring', 'dummy');
  }, false);
  expect(result).toContain('Working tree changes  3');
  expect(result).toContain('Author unknown. Concurrent edits may be included.');
  expect(result).toContain(JSON.stringify(file) + '  ·  untracked  ·  previously dirty');
  expect(result).not.toMatch(/sibling|syntheticmaskedstring|\u202e|\u001b|concurrent edit/);
}));

it('limits the filename display without hiding the number of changed paths', () => project(async () => {
  const result = await task(() => {
    for (let i = 0; i < 15; i++) writeFileSync('draft-' + i, '');
  }, false);
  expect(result).toContain('Working tree changes  15');
  expect(result.match(/draft-/g)).toHaveLength(12);
  expect(result).toContain('and 3 more');
}));

it('never mistakes a change of HEAD or even a branch switch at the same commit for a clean result', () => project(async git => {
  writeFileSync('a', 'first');
  git('add', 'a');
  const result = await task(() => commit(git));
  expect(JSON.parse(result)).toMatchObject({ changedPaths: null, workspace: { state: 'base-changed' } });
  const switched = await task(() => { git('checkout', '-qb', 'same-content'); }, false);
  expect(switched).toContain('The Git base changed');
}));

it('separates missing Git data, expired deadlines and interrupted capture from a clean comparison', () => project(async () => {
  const env = tenv({ PATH: process.env.PATH });
  const signal = new AbortController().signal;
  expect(await workspaceSnapshot(env, 0, signal)).toBeNull();
  expect(await workspaceSnapshot(env, Infinity, AbortSignal.abort())).toBeNull();
  expect(await workspaceSnapshot({ ...env, PATH: tmp() }, Infinity, signal)).toBeNull();
  const clean = JSON.parse(await task(() => {}));
  expect(clean).toMatchObject({ changedPaths: 0, workspace: { state: 'observed' } });
  process.chdir(tmp());
  expect(JSON.parse(await task(() => {}))).toMatchObject({ changedPaths: null, workspace: { state: 'unavailable' } });
}));

it('declines to compare an unresolved merge instead of reporting a false zero', () => project(async git => {
  writeFileSync('a', 'base');
  const id = git('hash-object', '-w', 'a').trim();
  const result = await task(() => {
    execFileSync('git', ['update-index', '--index-info'], {
      env: tenv({ PATH: process.env.PATH }), input: [1, 2, 3].map(stage => '100644 ' + id + ' ' + stage + '\ta\n').join(''),
    });
  });
  expect(JSON.parse(result)).toMatchObject({ changedPaths: null, workspace: { state: 'unavailable' } });
}));

it('compares file states by value even when the entry has no prototype', () => {
  const entry = { staged: 'x', unstaged: 'changed' };
  const snapshot = { head: 'same', branch: 'same', prefix: '', entries: new Map([['a', entry]]) };
  const copy = Object.assign(Object.create(null), entry);
  expect(compareWorkspace(snapshot, { ...snapshot, entries: new Map([['a', copy]]) })).toMatchObject({ count: 0 });
});

it('counts different entries symmetrically regardless of order and never reports a path twice', () => {
  type Snapshot = NonNullable<Awaited<ReturnType<typeof workspaceSnapshot>>>;
  const entries = fc.dictionary(fc.constantFrom('a', 'b', 'c', 'd'), fc.oneof(
    fc.record({ staged: fc.constantFrom('x', 'y') }), fc.record({ untracked: fc.string({ minLength: 1 }) }),
    fc.record({ staged: fc.constant('x'), unstaged: fc.constant('changed') })));
  fc.assert(fc.property(entries, entries, (a, b) => {
    const left: Snapshot = { head: 'same', branch: 'same', prefix: '', entries: new Map(Object.entries(a)) };
    const right = { ...left, entries: new Map(Object.entries(b).reverse()) };
    const count = ['a','b','c','d'].filter(k => JSON.stringify(a[k]) !== JSON.stringify(b[k])).length;
    expect(compareWorkspace(left, left)).toMatchObject({ state: 'observed', count: 0, lines: [] });
    for (const delta of [compareWorkspace(left, right), compareWorkspace(right, left)]) {
      expect(delta).toMatchObject({ state: 'observed', count });
      if (delta.state === 'observed') expect(new Set(delta.lines).size).toBe(count);
    }
  }));
});
