import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makePrivateFolder, stateDir, writePrivate, type Env } from '../core/state.mts';

export const categories = ['tests', 'build', 'types', 'lint'] as const;
export type Category = typeof categories[number];
export type LearningScope = { project: string; policy: string };
type Sample = { id: string; time: number; category: Category; failed: boolean; policy: string; conditions?: string; corrected?: true };
type State = { version: 1; revision: string; enabled: boolean; imported: string[] | null; samples: Sample[] };
type Result = 'pass' | 'fail';
export type LearningChange = { action: 'on' | 'off' | 'reset' }
  | { action: 'correct'; id: string; result: Result } | { action: 'forget'; id: string };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const randomId = () => randomBytes(8).toString('hex');
const idPattern = /^[a-f0-9]{16}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const lifetime = 30 * 86400000;

export function learningScope(project: string, fingerprint: string): LearningScope {
  return { project: digest(project), policy: digest(digest(JSON.stringify([project, fingerprint]))) };
}

function load(file: string): unknown {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.nlink !== 1 || info.size > 131072) throw Error();
  return JSON.parse(readFileSync(file, 'utf8'));
}

function checkFolder(folder: string) {
  const info = lstatSync(folder, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw Error();
}

function takeLock(folder: string) {
  checkFolder(folder);
  const owner = process.pid + '-' + randomId();
  const staged = folder + '-' + owner;
  mkdirSync(staged, { mode: 0o700 });
  const release = (dir: string, name: string) => {
    unlinkSync(path.join(dir, name));
    rmdirSync(dir);
  };
  try {
    writeFileSync(path.join(staged, owner), '', { flag: 'wx', mode: 0o600 });
    try {
      renameSync(staged, folder);
    } catch (error) {
      checkFolder(folder);
      const entries = readdirSync(folder);
      const match = entries.length === 1 && /^([1-9]\d{0,9})-[a-f0-9]{16}$/.exec(entries[0]);
      if (!match) throw error;
      try {
        process.kill(Number(match[1]), 0);
        throw error;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') throw cause;
      }
      release(folder, entries[0]);
      renameSync(staged, folder);
    }
  } catch (error) {
    if (lstatSync(path.join(staged, owner), { throwIfNoEntry: false })) release(staged, owner);
    else rmdirSync(staged);
    throw error;
  }
  return () => release(folder, owner);
}

function validSample(row: Sample) {
  return row && categories.includes(row.category) && typeof row.failed === 'boolean'
    && Number.isSafeInteger(row.time) && row.time >= 0;
}

function readState(file: string, now: number): State {
  const state = load(file) as State | undefined;
  if (state === undefined) return { version: 1, revision: 'initial', enabled: true, imported: [], samples: [] };
  if (state?.version !== 1 || typeof state.enabled !== 'boolean' || typeof state.revision !== 'string' ||
    (state.revision !== 'initial' && !idPattern.test(state.revision)) ||
    (state.imported !== null && (!Array.isArray(state.imported) || !state.imported.every(item => typeof item === 'string' && hashPattern.test(item)))) ||
    !Array.isArray(state.samples) || state.samples.length > 128 ||
    !state.samples.every(row => validSample(row) && typeof row.id === 'string' && idPattern.test(row.id)
      && typeof row.policy === 'string' && hashPattern.test(row.policy) && (row.corrected === undefined || row.corrected === true)
      && (row.conditions === undefined || (typeof row.conditions === 'string' && hashPattern.test(row.conditions)))) ||
    new Set(state.samples.map(s => s.id)).size !== state.samples.length) throw Error();
  const { version, revision, enabled, imported } = state;
  return { version, revision, enabled, imported, samples: state.samples.filter(s => s.time >= now - lifetime).map(
    ({ time, policy, id, category, corrected, failed, conditions }) => ({ time, policy, id, category, corrected, failed, conditions })) };
}

function includeLegacy(folder: string, state: State, policy: string, now: number) {
  if (!state.imported || state.imported.includes(policy)) return;
  const prior = load(path.join(folder, policy + '.json'));
  if (prior === undefined) return;
  if (!Array.isArray(prior) || prior.length > 128) throw Error();
  const samples: Sample[] = [];
  for (const [index, row] of prior.entries()) {
    if (!validSample(row) || row.time < now - lifetime || row.time > now) continue;
    const { time, category, failed } = row;
    const id = digest(JSON.stringify([policy, index, time, category, failed])).slice(0, 16);
    samples.push({ id, policy, time, category, failed });
  }
  state.samples = [...samples, ...state.samples].sort((a, b) => a.time - b.time).slice(-128);
  state.imported.push(policy);
}

function current(state: State, scope: LearningScope, now: number) {
  return state.samples.filter(s => s.policy === scope.policy && s.time <= now && s.time >= now - lifetime);
}

export function repeatedChecks(samples: readonly Sample[], category: Category, now: number) {
  const recent = samples.filter(s => s.category === category && s.time >= now - lifetime && s.time <= now).slice(-8);
  const failedAgain = recent.filter(s => s.failed).length;
  const comparable = recent.every(row => row.conditions === recent[0].conditions);
  return { recent: recent.length, failedAgain, favorsFrontier: comparable && failedAgain >= 3 && failedAgain * 5 >= recent.length * 3 };
}

export function learningStore(env: Env, scope: LearningScope) {
  const { project, policy } = scope;
  if (!hashPattern.test(project) || !hashPattern.test(policy)) throw Error();
  const folder = path.join(stateDir(env), 'learning');
  const file = path.join(folder, 'p-' + project + '.json');
  const lock = file + '.lock';
  function projectState(now: number) {
    checkFolder(folder);
    return readState(file, now);
  }
  function read(now: number) {
    const state = projectState(now);
    includeLegacy(folder, state, policy, now);
    return state;
  }
  function change(now: number, apply: (state: State) => boolean) {
    checkFolder(folder);
    makePrivateFolder(env, folder);
    const unlock = takeLock(lock);
    try {
      const state = read(now);
      if (lstatSync(file + '.' + process.pid + '.tmp', { throwIfNoEntry: false })) throw Error();
      if (apply(state)) writePrivate(env, file, JSON.stringify(state));
    } finally {
      unlock();
    }
  }
  return {
    enabled() {
      try { return projectState(Date.now()).enabled; }
      catch { return false; }
    },
    session(now: number) {
      const state = read(now);
      return { revision: state.revision, enabled: state.enabled, samples: current(state, scope, now) };
    },
    active(revision: string, now: number) {
      const state = projectState(now);
      return state.enabled && state.revision === revision;
    },
    save(revision: string, results: ReadonlyMap<Category, Pick<Sample, 'time' | 'failed' | 'conditions'>>, now: number) {
      change(now, state => {
        if (!state.enabled || state.revision !== revision) return false;
        for (const [category, { time, failed, conditions }] of results) {
          if (conditions !== undefined && !hashPattern.test(conditions)) throw Error();
          if (time <= now && time >= now - lifetime) state.samples.push({ id: randomId(), policy, time, category, failed, conditions });
        }
        state.samples = state.samples.sort((a, b) => a.time - b.time).slice(-128);
        return true;
      });
    },
    update(edit: LearningChange, now: number) {
      change(now, state => {
        if (edit.action === 'reset') {
          state.samples = [];
          state.imported = null;
        } else if (edit.action === 'correct' || edit.action === 'forget') {
          const sample = current(state, scope, now).find(s => s.id === edit.id);
          if (edit.action === 'forget') {
            if (!sample) return false;
            state.samples = state.samples.filter(s => s !== sample);
          } else {
            if (!sample) throw Error('missing-observation');
            if (sample.corrected && sample.failed === (edit.result === 'fail')) return false;
            sample.failed = edit.result === 'fail';
            sample.corrected = true;
          }
        } else {
          const enabled = edit.action === 'on';
          if (state.enabled === enabled) return false;
          state.enabled = enabled;
        }
        state.revision = randomId();
        return true;
      });
    },
    inspect(now: number) {
      const state = read(now);
      const samples = current(state, scope, now);
      const summarize = (rows: Sample[]) => Object.fromEntries(categories.map(category => [category, repeatedChecks(rows, category, now)]));
      return {
        enabled: state.enabled, scope: project.slice(0, 12), policy: policy.slice(0, 12),
        categories: summarize(samples),
        groups: [...new Set(samples.map(row => row.conditions))].map(key => ({
          conditions: key?.slice(0, 12) ?? null, categories: summarize(samples.filter(row => row.conditions === key)),
        })),
        observations: samples.map(({ id, time, category, failed, corrected, conditions }) => ({
          ...(conditions && { conditions: conditions.slice(0, 12) }),
          id, ageSeconds: Math.floor((now - time) / 1000), category, result: failed ? 'fail' : 'pass', corrected: Boolean(corrected),
        })),
      };
    },
  };
}
