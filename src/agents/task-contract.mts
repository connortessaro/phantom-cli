import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { die } from '../core/errors.mts';
import { isObject } from '../local/chat-answer.mts';
import { shown } from '../local/redact.mts';
import { watchFiles } from './task-check.mts';

const actions = {
  dependency: 'Restore the missing dependency and run the check again.',
  permission: 'Review access to the required file or tool.',
  flaky: 'Rerun the check on unchanged files to confirm the result.',
  'output-limit': 'Review the output limit before another attempt.',
  unavailable: 'Check whether the verifier can run in this folder.',
};
type Blocker = keyof typeof actions | 'decision';
type ExitAction = { kind: 'decision'; question: string } | { kind: keyof typeof actions };
type AcceptanceCheck = {
  id: string; criterion: string; command: string[]; failExitCodes: number[]; failureHints: Map<number, string>;
  blockers: Map<number, ExitAction>;
};
export type CheckResult = { id: string; grade: 'pass' | 'fail' | 'unknown'; exit: number | null; elapsedMs: number; blocker?: Blocker };
export type CheckHistory = Map<string, CheckResult[]>;

function invalid(): never {
  die('Use a trusted version 1 task contract with a goal, files, protect and named checks. See phantom task --help.', 'task_contract', 2);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && !value.includes('\0');
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(text);
}

function blockersFor(value: unknown, failures: number[]) {
  const blockers = new Map<number, ExitAction>();
  if (value === undefined) return blockers;
  if (!isObject(value) || !Object.keys(value).length) invalid();
  for (const [key, action] of Object.entries(value)) {
    const exit = Number(key);
    if (String(exit) !== key || !Number.isInteger(exit) || exit < 1 || exit > 255 || failures.includes(exit)) invalid();
    if (typeof action === 'string' && Object.hasOwn(actions, action)) {
      blockers.set(exit, { kind: action as keyof typeof actions });
    } else {
      if (!isObject(action) || Object.keys(action).length !== 1) invalid();
      const { question } = action;
      if (!text(question) || question.length > 240 || !question.endsWith('?') || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(question)
        || shown(question) !== question) invalid();
      blockers.set(exit, { kind: 'decision', question });
    }
  }
  return blockers;
}

export function nextCheckAction(result: CheckResult, index: number, contract?: ReturnType<typeof loadContract>) {
  if (!result.blocker) return;
  if (result.blocker !== 'decision') return actions[result.blocker];
  const declared = result.exit !== null && contract?.criteria[index].blockers.get(result.exit);
  return declared && declared.kind === 'decision' ? declared.question : undefined;
}

function check(item: unknown): AcceptanceCheck {
  if (!isObject(item) || Object.keys(item).some(key => !['id','criterion','command','failExitCodes','failureHints','blockers'].includes(key))) invalid();
  const { id, criterion, command, failExitCodes = [1] } = item;
  if (!text(id) || !/^[a-z][a-z0-9-]{0,39}$/.test(id) || shown(id) !== id || !text(criterion) ||
      !strings(command) || !Array.isArray(failExitCodes) || !failExitCodes.length ||
      !failExitCodes.every(n => Number.isInteger(n) && n > 0 && n < 126)) invalid();
  const failureHints = new Map<number, string>();
  if (item.failureHints !== undefined) {
    if (!isObject(item.failureHints) || !Object.keys(item.failureHints).length) invalid();
    for (const [key, hint] of Object.entries(item.failureHints)) {
      const exit = Number(key);
      if (String(exit) !== key || !failExitCodes.includes(exit) || !text(hint) || shown(hint) !== hint) invalid();
      failureHints.set(exit, hint);
    }
  }
  return { id, criterion, command, failExitCodes, failureHints, blockers: blockersFor(item.blockers, failExitCodes) };
}

function read(file: string) {
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size <= 65536) return readFileSync(file, 'utf8');
  } catch {}
  invalid();
}

export function loadContract(file: string) {
  const raw = read(file);
  let data: unknown;
  try { data = JSON.parse(raw); } catch { invalid(); }
  if (!isObject(data) || Object.keys(data).some(key => !['version','goal','files','protect','checks'].includes(key))) invalid();
  const { version, goal, files, protect, checks } = data;
  if (version !== 1 || !text(goal) || goal.startsWith('-') || !strings(files) || !strings(protect) ||
      !Array.isArray(checks) || !checks.length || checks.length > 32) invalid();
  const criteria = checks.map(check);
  const protectedFiles = [file, ...protect].map(path => resolve(path));
  const paths = [...protectedFiles, ...files.map(path => resolve(path))];
  if (new Set(paths).size !== paths.length || new Set(criteria.map(c => c.id)).size !== criteria.length) invalid();
  const prompt = (initial?: readonly CheckResult[]) => [
    goal, '', initial ? 'Acceptance criteria before your changes' : 'Acceptance criteria',
    ...criteria.map((c, i) => {
      const result = initial?.[i];
      const prefix = result?.grade === 'pass' ? '[passed] ' : result?.grade === 'fail' ? '[failed] ' : '';
      return '- ' + prefix + c.criterion;
    }),
  ].join('\n');
  return { prompt, criteria, files, protectedFiles, confirm: () => { if (read(file) !== raw) invalid(); } };
}

export async function verifyContract(contract: ReturnType<typeof loadContract>,
  guard: Awaited<ReturnType<typeof watchFiles>>, stopped: () => boolean, run: (command: string[]) => Promise<number | null>,
  prepareRetry?: (checks: readonly CheckResult[]) => Promise<void>, history?: CheckHistory) {
  const checks: CheckResult[] = contract.criteria.map(({ id }) => ({ id, grade: 'unknown', exit: null, elapsedMs: 0 }));
  const snapshot = stopped() ? undefined : await watchFiles(contract.files, stopped);
  async function uncertainty() {
    if (stopped()) return 'stopped';
    if (!await guard?.matches()) return stopped() ? 'stopped' : 'protected-files-changed';
    if (!await snapshot?.matches()) return stopped() ? 'stopped' : 'result-files-changed-or-missing';
    return null;
  }
  let issue = await uncertainty();
  for (const [index, item] of contract.criteria.entries()) {
    if (issue) break;
    const started = performance.now();
    const exit = await run(item.command);
    const grade = exit === 0 ? 'pass' : exit !== null && item.failExitCodes.includes(exit) ? 'fail' : 'unknown';
    const blocker = exit === null ? 'unavailable' : item.blockers.get(exit)?.kind;
    checks[index] = { id: item.id, grade, exit, elapsedMs: Math.round(performance.now() - started), ...(blocker && { blocker }) };
    issue = await uncertainty();
  }
  if (history && !issue && snapshot) {
    const previous = history.get(snapshot.result.revision);
    if (previous && checks.some((item, i) => item.grade !== 'unknown' && previous[i].grade !== 'unknown' && item.grade !== previous[i].grade)) {
      issue = 'inconsistent-check';
    } else {
      history.set(snapshot.result.revision, checks);
    }
  }
  if (prepareRetry && !issue && checks.some(c => c.grade === 'fail') && checks.every(c => c.grade !== 'unknown')) {
    await prepareRetry(checks);
    issue = await uncertainty();
  }
  if (issue) for (const result of checks) {
    result.grade = 'unknown';
    delete result.blocker;
  }
  const unresolved = checks.filter(c => c.grade !== 'pass').map(c => c.id);
  const grade = checks.some(c => c.grade === 'fail') ? 'fail' : unresolved.length ? 'unknown' : 'pass';
  return {
    grade, checks, unresolved, issue, resultRevision: issue ? null : snapshot!.result.revision,
    checkStatus: issue === 'protected-files-changed' ? 'check files changed or unavailable'
      : issue === 'result-files-changed-or-missing' ? 'result files changed or unavailable'
      : issue === 'inconsistent-check' ? 'checks disagree on unchanged files'
      : (checks.length - unresolved.length) + '/' + checks.length + ' checks passed',
  } as const;
}
