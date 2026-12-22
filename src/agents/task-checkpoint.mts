import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CliError, die } from '../core/errors.mts';
import type { CommandInput } from '../core/helpers.mts';
import { loadPrivateRecord, lockPrivateRecord, savePrivateRecord } from '../core/private-record.mts';
import { stateDir, type Env } from '../core/state.mts';
import type { BudgetReceipt } from './task-budget.mts';
import { watchFiles } from './task-check.mts';
import type { verifyContract } from './task-contract.mts';
import { projectFingerprint, taskIdPattern } from './task-identity.mts';

type Verification = Awaited<ReturnType<typeof verifyContract>>;
type Grade = Verification['grade'];
type RecordState =
  | { state: 'incomplete' | 'abandoned'; gradeAtRun: 'unknown' }
  | { state: 'finished'; gradeAtRun: 'pass' | 'fail'; resultRevision: string }
  | { state: 'rechecked'; gradeAtRun: 'unknown'; recheckGrade: 'pass' | 'fail'; resultRevision: string };
type RecordData = RecordState & {
  version: 1; taskId: string; project: string; verifier: string;
  dispatches: number; recorded: number; priced: number; knownMicroUsd: number; budget: BudgetReceipt | null;
};
const fileFor = (env: Env, id: string) => path.join(stateDir(env), 'checkpoints', id + '.json');
const money = (value: number) => '$' + (value / 1e6).toFixed(6);
const count = (v: number) => Number.isSafeInteger(v) && v >= 0;
const digest = (v: string) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const graded = (v: Grade) => v === 'pass' || v === 'fail';

export function checkpointChild(env: Env, taskId: string, pid: number) {
  if (!taskIdPattern.test(taskId)) throw Error();
  return lockPrivateRecord(env, fileFor(env, taskId) + '.child', pid);
}

function validate(data: RecordData, taskId: string) {
  if (data?.version !== 1 || data.taskId !== taskId || data.project !== projectFingerprint() || !digest(data.verifier)
    || ![data.dispatches, data.recorded, data.priced, data.knownMicroUsd].every(count)
    || data.recorded > data.dispatches || data.priced > data.recorded || (!data.priced && data.knownMicroUsd)) throw Error();
  const fields = data.state === 'rechecked' ? 13 : data.state === 'finished' ? 12 : 11;
  if (Object.keys(data).length !== fields) throw Error();
  const budget = data.budget;
  if (budget !== null) {
    const { capMicroUsd, reservedMicroUsd, accountedMicroUsd, remainingMicroUsd } = budget;
    if (Object.keys(budget).length !== 4 || ![capMicroUsd, reservedMicroUsd, accountedMicroUsd, remainingMicroUsd].every(count)
      || !capMicroUsd || accountedMicroUsd !== data.knownMicroUsd || reservedMicroUsd + accountedMicroUsd + remainingMicroUsd !== capMicroUsd
      || (reservedMicroUsd > 0) !== (data.priced < data.dispatches)) throw Error();
  }
  if (data.state === 'finished') {
    if (!graded(data.gradeAtRun) || !digest(data.resultRevision)) throw Error();
  } else {
    if (data.gradeAtRun !== 'unknown') throw Error();
    if (data.state === 'rechecked') {
      if (!graded(data.recheckGrade) || !digest(data.resultRevision)) throw Error();
    } else if (data.state !== 'incomplete' && data.state !== 'abandoned') throw Error();
  }
  return data;
}

function unavailable(error: unknown): never {
  if (error instanceof CliError) throw error;
  die('Checkpoint unavailable. Check the task ID, starting folder and local state. A running task may still hold the file.', 'checkpoint_unavailable', 2);
}

function definite(result: Verification) {
  return result.resultRevision && graded(result.grade) && result.checks.every(c => graded(c.grade))
    ? { grade: result.grade, resultRevision: result.resultRevision } : undefined;
}

export function beginCheckpoint(env: Env, taskId: string, verifier: string, budget?: BudgetReceipt) {
  if (!taskIdPattern.test(taskId) || !digest(verifier)) unavailable(undefined);
  if (env.PHANTOM_AGENT_TOKEN) die('Start a checkpoint in your own terminal outside the agent.', 'checkpoint_agent', 2);
  const file = fileFor(env, taskId);
  let unlock: (() => void) | undefined;
  let current: RecordData | undefined;
  let failed = false;
  function commit(next: RecordData) {
    if (failed) return false;
    try {
      if (!isDeepStrictEqual(loadPrivateRecord(file), current)) throw Error();
      savePrivateRecord(env, file, validate(next, taskId));
      current = next;
      return true;
    } catch {
      failed = true;
      return false;
    }
  }
  try {
    unlock = lockPrivateRecord(env, file);
    if (!commit({ version: 1, taskId, project: projectFingerprint(), verifier, state: 'incomplete', gradeAtRun: 'unknown',
      dispatches: 0, recorded: 0, priced: 0, knownMicroUsd: 0, budget: budget ?? null })) throw Error();
  } catch (error) {
    unlock?.();
    unavailable(error);
  }
  return {
    admit(budget?: BudgetReceipt) {
      return commit({ ...current!, dispatches: current!.dispatches + 1, budget: budget ?? null });
    },
    record(price: number | null, budget?: BudgetReceipt) {
      return commit({ ...current!, recorded: current!.recorded + 1, priced: current!.priced + Number(price !== null),
        knownMicroUsd: current!.knownMicroUsd + (price ?? 0), budget: budget ?? null });
    },
    finish(result: Verification | undefined) {
      const checked = result && definite(result);
      if (checked) commit({ ...current!, state: 'finished', gradeAtRun: checked.grade, resultRevision: checked.resultRevision });
      return failed ? 'unavailable' : current!.state;
    },
    close: unlock,
  };
}

function show(input: CommandInput, data: RecordData, recovering = false) {
  const { taskId, state, gradeAtRun, dispatches, recorded, priced, knownMicroUsd, budget } = data;
  const recheckGrade = state === 'rechecked' ? data.recheckGrade : undefined;
  const grade = recheckGrade ?? gradeAtRun;
  const report = { taskId, state, gradeAtRun, recheckGrade, dispatches, recorded, priced, knownMicroUsd, budget };
  input.io.stdout(input.argv.includes('--json') ? JSON.stringify(report) + '\n' : [
    'PHANTOM  ·  Checkpoint ' + state + '  ·  ' + taskId,
    '  Check at run time ' + gradeAtRun + (recheckGrade ? '  ·  Recheck ' + recheckGrade : ''),
    '  ' + dispatches + ' provider attempt' + (dispatches === 1 ? '' : 's') + ' admitted  ·  ' + recorded + ' reported  ·  ' + (dispatches - priced) + ' unpriced',
    (dispatches && !priced ? '  Cost unknown' : '  Known list price ' + money(knownMicroUsd)) + (budget ? '  ·  Still reserved ' + money(budget.reservedMicroUsd) : ''),
    ...(recovering ? ['  No new model calls. The check applies to the files.'] : []),
    ...(state === 'incomplete' ? ['  After the task stops, check the files with your original trusted contract.',
      '  phantom task --recover ' + taskId + ' --contract FILE'] : []),
  ].join('\n') + '\n');
  return recovering ? grade === 'pass' ? 0 : grade === 'fail' ? 1 : 2 : 0;
}

function listUnfinished({ argv, env, io }: CommandInput) {
  const directory = path.join(stateDir(env), 'checkpoints');
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw Error();
  const project = projectFingerprint();
  const unfinished = [];
  for (const name of info ? readdirSync(directory).sort() : []) {
    if (!name.endsWith('.json') || !taskIdPattern.test(name.slice(0, -5))) continue;
    const data = loadPrivateRecord(path.join(directory, name)) as RecordData | undefined;
    if (data?.project !== project || data.state !== 'incomplete') continue;
    const { taskId, dispatches, priced, knownMicroUsd, budget } = validate(data, name.slice(0, -5));
    unfinished.push({ taskId, dispatches, priced, knownMicroUsd, reservedMicroUsd: budget?.reservedMicroUsd ?? null });
  }
  io.stdout(argv.includes('--json') ? JSON.stringify({ unfinished }) + '\n' : [
    'PHANTOM  ·  ' + unfinished.length + ' unfinished in this folder',
    ...unfinished.map(row => '  phantom task --status ' + row.taskId + '  ·  ' + (row.dispatches - row.priced) + ' unpriced' +
      (row.reservedMicroUsd === null ? '' : '  ·  Reserved ' + money(row.reservedMicroUsd))),
  ].join('\n') + '\n');
  return 0;
}

type Recovery = { verifier: string; files: string[]; verify: () => Promise<Verification>; stopped: () => boolean };

export async function checkpointCommand(input: CommandInput, recovery?: Recovery) {
  const { env, argv } = input;
  const [, action, taskId, ...rest] = argv;
  const listing = action === '--status' && !rest.length && (taskId === undefined || taskId === '--json' || taskId === '--table');
  if ((!listing && !taskIdPattern.test(taskId)) || (recovery ? action !== '--recover' : action !== '--status' && action !== '--abandon') ||
      (!recovery && (rest.length > 1 || rest.some(arg => !['--json','--table'].includes(arg)))))
    die('Use phantom task --status [TASK_ID] or phantom task --abandon TASK_ID.', 'task_usage', 2);
  if (env.PHANTOM_AGENT_TOKEN) die('Manage checkpoints in your own terminal outside the agent.', 'checkpoint_agent', 2);
  let release: (() => void) | undefined;
  try {
    if (listing) return listUnfinished(input);
    const file = fileFor(env, taskId);
    if (action !== '--status') {
      release = lockPrivateRecord(env, file);
      const noActiveChild = checkpointChild(env, taskId, process.pid);
      noActiveChild();
    }
    const row = validate(loadPrivateRecord(file) as RecordData, taskId);
    if (action === '--status') return show(input, row);
    if (action === '--abandon' && row.state === 'abandoned') return show(input, row);
    if (row.state === 'abandoned' || (action === '--abandon' && row.state !== 'incomplete'))
      die('This checkpoint is closed. Use --status to see the last result.', 'checkpoint_closed', 2);
    const save = (next: RecordData) => {
      if (!isDeepStrictEqual(loadPrivateRecord(file), row)) throw Error();
      savePrivateRecord(env, file, validate(next, taskId));
      return show(input, next, Boolean(recovery));
    };
    if (!recovery) return save({ ...row, state: 'abandoned', gradeAtRun: 'unknown' });
    if (row.verifier !== recovery.verifier)
      die('The contract or a protected check changed. Review the files before starting a new task.', 'checkpoint_stale', 2);
    if (row.state === 'finished' || row.state === 'rechecked') {
      const snapshot = await watchFiles(recovery.files, recovery.stopped);
      if (snapshot?.result.revision !== row.resultRevision || !await snapshot.matches())
        die('The result changed since the saved check. Use --check-only for a fresh check.', 'checkpoint_stale', 2);
      return show(input, row, true);
    }
    const checks = definite(await recovery.verify());
    if (!checks || recovery.stopped()) return show(input, row, true);
    return save({ ...row, state: 'rechecked', gradeAtRun: 'unknown', recheckGrade: checks.grade, resultRevision: checks.resultRevision });
  } catch (error) {
    unavailable(error);
  } finally {
    release?.();
  }
}
