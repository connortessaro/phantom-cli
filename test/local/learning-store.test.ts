import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { learningScope, learningStore, type Category } from '../../src/local/learning-store.mts';
import { cleanDirs, tenv, tmp } from '../helpers/env.ts';

afterEach(cleanDirs);
const day = 86400000;
const now = day * 40;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const failures = new Map<Category, { agent: 'opencode'; time: number; failed: boolean }>([['tests', { agent: 'opencode', time: now, failed: true }]]);

function stores() {
  const env = tenv();
  const scope = learningScope('one', 'current');
  const folder = path.join(env.PHANTOM_STATE_DIR!, 'learning');
  mkdirSync(folder, { mode: 0o700 });
  const file = path.join(folder, 'p-' + scope.project + '.json');
  return { env, folder, file, scope, store: learningStore(env, scope) };
}

it('imports each legacy file once, without private text, and never imports a previous policy after reset', () => {
  const { env, folder, file, scope, store } = stores();
  const legacy = digest(digest(JSON.stringify(['one', 'current'])));
  expect(scope.policy).toBe(legacy);
  const samples = [true, true, false].map(failed => ({ time: now - day, category: 'tests', failed, raw: 'private-input' }));
  const alternate = learningScope('one', 'alternate');
  for (const policy of [legacy, alternate.policy]) writeFileSync(path.join(folder, policy + '.json'), JSON.stringify(samples));
  const original = store.inspect(now);
  expect(store.inspect(now)).toEqual(original);
  expect(original.observations).toHaveLength(3);
  expect(new Set(original.observations.map(o => o.id)).size).toBe(3);
  expect(original.observations.every(s => s.ageSeconds === 86400)).toBe(true);
  expect(lstatSync(file, { throwIfNoEntry: false })).toBeUndefined();
  const id = original.observations[0].id;
  store.update({ action: 'forget', id }, now);
  store.save(store.session(now).revision, failures, now);
  expect(store.inspect(now).observations).toHaveLength(3);
  expect(store.inspect(now).observations.find(o => o.id === id)).toBeUndefined();
  expect(readFileSync(file, 'utf8')).not.toContain('private');
  expect(lstatSync(file).mode & 0o777).toBe(0o600);
  store.update({ action: 'reset' }, now);
  expect(learningStore(env, alternate).inspect(now).observations).toEqual([]);
  expect(store.inspect(now).observations).toEqual([]);
});

it('keeps a bounded rolling history and counts exactly the last eight unexpired results per category', () => {
  const { store } = stores();
  const { revision } = store.session(now);
  for (let i = 0; i < 132; i++) store.save(revision, new Map([['tests', { agent: 'opencode', time: now + i, failed: i < 129 }]]), now + i);
  expect(store.inspect(now + 131).observations).toHaveLength(128);
  expect(store.inspect(now + 131).categories.tests).toEqual({ recent: 8, failedAgain: 5, favorsFrontier: true });
  store.save(revision, new Map([['tests', { agent: 'opencode', time: now + 132, failed: false }]]), now + 132);
  const before = store.inspect(now + 132);
  store.save(revision, failures, now + 132);
  expect(store.inspect(now + 132)).toEqual(before);
  expect(store.inspect(now + 132).categories.tests.favorsFrontier).toBe(false);
  expect(store.inspect(now - day).observations).toHaveLength(0);
  expect(store.inspect(now + 30 * day + 132).observations).toHaveLength(1);
  expect(store.inspect(now + 31 * day).observations).toEqual([]);
});

it('never changes the live writer’s lock or loses an earlier save when a process exits during a write', () => {
  const { file, store, folder } = stores();
  const { revision } = store.session(now);
  store.save(revision, failures, now);
  const lock = file + '.lock';
  const token = '0123456789abcdef';
  mkdirSync(lock);
  const writer = path.join(lock, process.pid + '-' + token);
  writeFileSync(writer, '');
  expect(() => store.update({ action: 'reset' }, now)).toThrow();
  expect(readdirSync(lock)).toEqual([process.pid + '-' + token]);
  expect(store.inspect(now).observations).toHaveLength(1);
  const finished = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  renameSync(writer, path.join(lock, finished + '-' + token));
  store.save(revision, failures, now + 1);
  expect(store.inspect(now + 1).observations).toHaveLength(2);
  expect(readdirSync(folder)).toHaveLength(1);
});

it('refuses a linked learning folder, a damaged file and invalid observations without exposing or overwriting them', () => {
  const { file, store, scope } = stores();
  const other = tenv();
  const outside = tmp();
  symlinkSync(outside, path.join(other.PHANTOM_STATE_DIR!, 'learning'), 'dir');
  expect(() => learningStore(other, scope).update({ action: 'off' }, now)).toThrow();
  expect(readdirSync(outside)).toEqual([]);
  const bad = { version: 1, revision: 'initial', enabled: true, imported: [], samples: [
    { policy: scope.policy, category: 'tests', time: now, failed: true, id: 'private-input' },
  ] };
  for (const text of ['{', JSON.stringify(bad), 'null', 'x'.repeat(131073)]) {
    writeFileSync(file, text);
    expect(store.enabled()).toBe(false);
    expect(() => store.inspect(now)).toThrow();
    expect(() => store.save('initial', failures, now)).toThrow();
    expect(readFileSync(file, 'utf8')).toBe(text);
  }
});
