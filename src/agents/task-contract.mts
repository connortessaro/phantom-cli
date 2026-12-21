import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { die } from '../core/errors.mts';
import { isObject } from '../local/chat-answer.mts';
import { shown } from '../local/redact.mts';
import { watchFiles } from './task-check.mts';

type AcceptanceCheck = { id: string; criterion: string; command: string[]; failExitCodes: number[]; failureHints: Map<number, string> };
export type CheckResult = { id: string; grade: 'pass' | 'fail' | 'unknown'; exit: number | null; elapsedMs: number };

function invalid(): never {
  die('Use a trusted version 1 task contract with a goal, files, protect and named checks. See phantom task --help.', 'task_contract', 2);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && !value.includes('\0');
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(text);
}

function check(item: unknown): AcceptanceCheck {
  if (!isObject(item) || Object.keys(item).some(key => !['id','criterion','command','failExitCodes','failureHints'].includes(key))) invalid();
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
  return { id, criterion, command, failExitCodes, failureHints };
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
  const prompt = [goal, '', 'Acceptance criteria', ...criteria.map(c => '- ' + c.criterion)].join('\n');
  return { prompt, criteria, files, protectedFiles, confirm: () => { if (read(file) !== raw) invalid(); } };
}

export async function verifyContract(contract: ReturnType<typeof loadContract>,
  guard: Awaited<ReturnType<typeof watchFiles>>, stopped: () => boolean, run: (command: string[]) => Promise<number | null>,
  prepareRetry?: (checks: readonly CheckResult[]) => Promise<void>) {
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
    checks[index] = { id: item.id, grade, exit, elapsedMs: Math.round(performance.now() - started) };
    issue = await uncertainty();
  }
  if (prepareRetry && !issue && checks.some(c => c.grade === 'fail') && checks.every(c => c.grade !== 'unknown')) {
    await prepareRetry(checks);
    issue = await uncertainty();
  }
  if (issue) for (const result of checks) result.grade = 'unknown';
  const unresolved = checks.filter(c => c.grade !== 'pass').map(c => c.id);
  const grade = checks.some(c => c.grade === 'fail') ? 'fail' : unresolved.length ? 'unknown' : 'pass';
  return {
    grade, checks, unresolved, issue, resultRevision: issue ? null : snapshot!.result.revision,
    checkStatus: issue === 'protected-files-changed' ? 'check files changed or unavailable'
      : issue === 'result-files-changed-or-missing' ? 'result files changed or unavailable'
      : (checks.length - unresolved.length) + '/' + checks.length + ' checks passed',
  };
}
