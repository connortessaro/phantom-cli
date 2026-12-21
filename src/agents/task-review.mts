import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { CliError, die } from '../core/errors.mts';
import type { CommandInput } from '../core/helpers.mts';
import { loadPrivateRecord, lockPrivateRecord, savePrivateRecord } from '../core/private-record.mts';
import { stateDir, type Env } from '../core/state.mts';
import { shown } from '../local/redact.mts';
import { watchFiles } from './task-check.mts';
import type { CheckResult } from './task-contract.mts';

type Identity = { version: 1; taskId: string; project: string; gradeAtRun: CheckResult['grade'] };
type Review = Identity & ({ state: 'withdrawn' } |
  { state: 'pending' | 'accepted' | 'rejected'; files: string[]; revision: string });
type Action = 'accept' | 'reject' | 'withdraw' | undefined;
const project = () => createHash('sha256').update(realpathSync(process.cwd())).digest('hex');
const recordPath = (env: Env, id: string) => path.join(stateDir(env), 'reviews', id + '.json');

function validNames(names: string[]) {
  return Array.isArray(names) && names.length > 0 && names.length <= 32 && new Set(names).size === names.length &&
    names.every(name => typeof name === 'string' && name.trim() && !name.startsWith('-') && Buffer.byteLength(name) <= 1024 &&
      !/[\p{Cc}\p{Cf}]/u.test(name) && shown(name) === name && !path.isAbsolute(name) &&
      !name.split(path.sep).some(part => !part || part === '..' || part === '.'));
}

function regularFiles(names: string[], allowMissing: boolean) {
  try {
    return names.map(name => {
      const parts = name.split(path.sep);
      let file = realpathSync(process.cwd());
      for (const [i, part] of parts.entries()) {
        file = path.join(file, part);
        const info = lstatSync(file, { throwIfNoEntry: false });
        if (!info && allowMissing) continue;
        if (i < parts.length - 1 ? !info?.isDirectory() : !info?.isFile() || info.nlink !== 1) throw Error();
      }
      return file;
    });
  } catch {
    return undefined;
  }
}

export function validateReviewFiles(names: string[]) {
  if (!validNames(names) || !regularFiles(names, true))
    die('Use --review-file once per result. Choose regular files relative to this folder, without links.', 'review_files', 2);
}

export async function watchReview(names: string[], stopped: () => boolean) {
  const files = regularFiles(names, false);
  const snapshot = files && await watchFiles(files, stopped);
  if (!snapshot) return;
  return async () => regularFiles(names, false) && await snapshot.matches() ? snapshot.revisionForReview() : undefined;
}

export function openReview(env: Env, taskId: string, gradeAtRun: Identity['gradeAtRun'], files: string[], revision?: string) {
  if (!files.length) return;
  if (revision) {
    try {
      const file = recordPath(env, taskId);
      const unlock = lockPrivateRecord(env, file);
      try {
        if (loadPrivateRecord(file) !== undefined) throw Error();
        const review: Review = { version: 1, taskId, gradeAtRun, project: project(), state: 'pending', files, revision };
        savePrivateRecord(env, file, review);
        return { state: 'pending', files: files.length };
      } finally {
        unlock();
      }
    } catch {}
  }
  return { state: 'unavailable', files: files.length };
}

function readReview(file: string, taskId: string) {
  const row = loadPrivateRecord(file) as Review;
  if (row?.version !== 1 || row.taskId !== taskId || row.project !== project() ||
    !['pass', 'fail', 'unknown'].includes(row.gradeAtRun)) throw Error();
  if (row.state !== 'withdrawn' && (!['pending', 'accepted', 'rejected'].includes(row.state) ||
    !validNames(row.files) || typeof row.revision !== 'string' || !/^[a-f0-9]{64}$/.test(row.revision))) throw Error();
  return row;
}

async function decide(env: Env, taskId: string, action: Action) {
  const file = recordPath(env, taskId);
  const unlock = action && lockPrivateRecord(env, file);
  try {
    const row = readReview(file, taskId);
    const { gradeAtRun, state } = row;
    if (action === 'withdraw' || (state === 'withdrawn' && !action)) {
      const withdrawn: Review = { version: 1, taskId, gradeAtRun, project: row.project, state: 'withdrawn' };
      if (state !== 'withdrawn') savePrivateRecord(env, file, withdrawn);
      return { state: withdrawn.state, gradeAtRun, names: [] };
    }
    if (state === 'withdrawn') die('This review was withdrawn. Start a new task to review another result.', 'review_conflict', 2);
    const check = await watchReview(row.files, () => false);
    if (await check?.() !== row.revision) return { state: 'stale', gradeAtRun, names: row.files };
    const next = action === 'accept' ? 'accepted' : action === 'reject' ? 'rejected' : state;
    if (state !== next) {
      if (state !== 'pending') die('This review already has a decision. Withdraw it to clear the record.', 'review_conflict', 2);
      savePrivateRecord(env, file, { ...row, state: next });
    }
    return { state: next, gradeAtRun, names: row.files };
  } finally {
    unlock?.();
  }
}

export async function reviewCommand({ argv, io, env }: CommandInput) {
  const [, , taskId, ...args] = argv;
  const format = args.at(-1);
  if (format === '--table' || format === '--json') args.pop();
  const action = args[0];
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(taskId) ||
    args.length > 1 || (action !== undefined && action !== 'accept' && action !== 'reject' && action !== 'withdraw'))
    die('Use phantom task --review TASK_ID [accept|reject|withdraw] [--json].', 'task_usage', 2);
  if (env.PHANTOM_AGENT_TOKEN) die('Run the review in your own terminal outside the agent.', 'review_agent', 2);
  const { state, gradeAtRun, names } = await decide(env, taskId, action).catch(error => {
    if (error instanceof CliError) throw error;
    die('Review unavailable. Check the task ID, starting folder and local state, then retry.', 'review_unavailable', 2);
  });
  const command = 'phantom task --review ' + taskId;
  io.stdout(format === '--json' ? JSON.stringify({ taskId, gradeAtRun, state, files: names.length }) + '\n' : [
    'PHANTOM  ·  Review ' + state + '  ·  Check at run time ' + gradeAtRun,
    ...names.map(name => '  ' + shown(JSON.stringify(name))),
    ...(state === 'stale' ? ['  Files changed or are unavailable. Start a new task to review the current files.'] : []),
    ...(state === 'pending' ? ['  ' + command + ' accept', '  ' + command + ' reject'] : []),
    ...(state === 'withdrawn' ? [] : ['  ' + command + ' withdraw']),
  ].join('\n') + '\n');
  return state === 'stale' ? 2 : 0;
}
