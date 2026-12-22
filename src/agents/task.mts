import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { findModel, loadCatalog } from '../catalog/catalog.mts';
import { die } from '../core/errors.mts';
import type { CommandInput } from '../core/helpers.mts';
import type { Env } from '../core/state.mts';
import type { OpenCodeRequestKind, WorkerName } from '../local/agent-headers.mts';
import type { Tier } from '../local/config.mts';
import { shown } from '../local/redact.mts';
import type { RequestRecord } from '../local/request-log.mts';
import { coverage, identifyModel } from '../local/provider-evidence.mts';
import { whyInWords } from '../local/status-line.mts';
import { protectCheck, type ProtectedCheck } from './task-check.mts';
import { quoteChat, readMicroUsd, taskBudget, type BudgetReceipt, type ChatQuote } from './task-budget.mts';
import { loadContract, verifyContract, nextCheckAction, type CheckHistory, type CheckResult } from './task-contract.mts';
import { taskRecovery, recoveryText, type RecoveryReceipt } from './task-recovery.mts';
import { openReview, reviewCommand, validateReviewFiles, watchReview } from './task-review.mts';
import { beginCheckpoint, checkpointChild, checkpointCommand } from './task-checkpoint.mts';
import { compareWorkspace, workspaceLines, workspaceSnapshot, type WorkspaceComparison } from './task-changes.mts';
import { taskIdPattern } from './task-identity.mts';
import type { TypeCheck } from './type-checks.mts';

export type TaskSession = {
  signal?: AbortSignal;
  contract?: boolean;
  recovery?: ReturnType<typeof taskRecovery>;
  mayRoute(): boolean;
  quote?: (provider: string, model: string, endpoint: string, body: Record<string, unknown>) => ChatQuote | null;
  admit(quote?: ChatQuote | null): number | null;
  start(bin: string, args: string[], env: Env): Promise<number>;
  record(sequence: number, record: RequestRecord, actual: Tier, worker: WorkerName, kind: OpenCodeRequestKind | undefined,
    provider: string, editFailures: number | null, observedModel?: string | null, typeCheck?: TypeCheck): void;
};

function usage(): never {
  die('Use phantom task "<goal>" [--max-usd AMOUNT] [--max-requests N] [--timeout-seconds N] [--protect-check FILE] [--json] [-- program args...]. For one retry, use phantom task --contract FILE --retry-on-failure.', 'task_usage');
}

function options(input: string[]) {
  const path = input[1] === '--contract' ? input[2] : input[1]?.match(/^--contract=(.*)$/)?.[1];
  if (path !== undefined && (!path.trim() || path.startsWith('-'))) usage();
  const contract = path ? loadContract(path) : undefined;
  const argv = contract ? ['task', contract.prompt(), ...input.slice(input[1] === '--contract' ? 3 : 2)] : input;
  const [, goal] = argv;
  if (!goal?.trim() || goal.startsWith('-')) usage();
  const split = argv.indexOf('--');
  const check = split < 0 ? [] : argv.slice(split + 1);
  if (split >= 0 && (contract || !check[0]?.trim())) usage();
  const flags = new Map<string, number>();
  let retryTier: Tier | undefined;
  const protectedFiles = new Set<string>();
  const reviewFiles: string[] = [];
  for (let i = 2; i < (split < 0 ? argv.length : split); i++) {
    const review = /^--review-file(?:=(.*))?$/s.exec(argv[i]);
    if (review) {
      reviewFiles.push(review[1] ?? argv[++i]);
      continue;
    }
    const guard = /^--protect-check(?:=(.*))?$/.exec(argv[i]);
    if (guard) {
      const file = guard[1] ?? argv[++i];
      if (!check.length || !file?.trim() || file.startsWith('-') || protectedFiles.has(resolve(file))) usage();
      protectedFiles.add(resolve(file));
      continue;
    }
    const match = /^(--json|--table|--check-only|--check-first|--checkpoint|--retry-on-failure|--max-usd|--max-requests|--timeout-seconds)(?:=(.*))?$/.exec(argv[i]);
    if (!match || flags.has(match[1])) usage();
    const [, key, inline] = match;
    if (key === '--retry-on-failure') {
      if (inline !== undefined && inline !== 'standard' && inline !== 'frontier') usage();
      retryTier = inline;
      flags.set(key, 1);
      continue;
    }
    const toggle = ['--json', '--table', '--check-only', '--check-first', '--checkpoint'].includes(key);
    if (toggle && inline !== undefined) usage();
    const value = toggle ? '1' : inline ?? argv[++i];
    if (key === '--max-usd') {
      flags.set(key, readMicroUsd(value) ?? usage());
      continue;
    }
    if (!/^[1-9]\d{0,5}$/.test(value)) usage();
    flags.set(key, Number(value));
  }
  if (flags.has('--json') && flags.has('--table')) usage();
  const retry = flags.has('--retry-on-failure');
  const checkOnly = flags.has('--check-only');
  const checkFirst = flags.has('--check-first');
  const checkpoint = flags.has('--checkpoint');
  if (checkpoint && (!contract || checkOnly)) usage();
  if (((retry || checkFirst || checkOnly) && !contract) || (checkOnly && (retry || checkFirst || reviewFiles.length))) usage();
  if (reviewFiles.length) validateReviewFiles(reviewFiles);
  const mode = checkOnly ? 'check-only' : checkFirst ? 'check-first' : undefined;
  return { goal, contract, check, mode, retry, retryTier, reviewFiles, checkpoint, protectedFiles: contract?.protectedFiles ?? [...protectedFiles],
    json: flags.has('--json'), maxRequests: flags.get('--max-requests'), seconds: flags.get('--timeout-seconds'), capMicroUsd: flags.get('--max-usd') };
}

function checkEnv(env: Env): Env {
  return { PATH: env.PATH, HOME: env.HOME, TMPDIR: env.TMPDIR, LANG: env.LANG, SystemRoot: env.SystemRoot };
}

function runProcess(bin: string, args: string[], env: Env, quiet: boolean, signal: AbortSignal,
  track?: (pid: number) => () => void): Promise<number | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32';
    const child = spawn(bin, args, { env, detached: group, stdio: quiet ? 'ignore' : ['ignore', 2, 2] });
    const stop = () => {
      try {
        if (group && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
    };
    let untrack: (() => void) | undefined;
    const done = (code: number | null) => {
      signal.removeEventListener('abort', stop);
      child.off('close', done);
      try {
        untrack?.();
      } catch {
        reject(new Error('Could not release the checkpoint lock.'));
        return;
      }
      resolve(code);
    };
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', () => done(null));
    child.once('close', done);
    if (child.pid && track) {
      try {
        untrack = track(child.pid);
      } catch {
        stop();
        reject(new Error('Could not save the running process in this checkpoint.'));
      }
    }
  });
}

type Step = {
  execution?: RequestRecord['execution'];
  typeCheck?: TypeCheck;
  sequence: number; attemptId: string; status: number | null; heldRequests: number | null; servedModel: string | null;
  modelEvidence: 'matched' | 'different' | 'unknown' | 'conflicting';
  requestId: string; editFailures: number | null; worker: WorkerName; kind: string; picked: Tier; target: Tier; model: string; reason: string;
  outcome: RequestRecord['outcome']; tokens: RequestRecord['tokens']; ms: RequestRecord['ms'];
  listPriceMicroUsd: number | null;
};

function modelLabel({ model, modelEvidence, servedModel }: Step): string {
  const requested = 'requested ' + model + ' · ';
  switch (modelEvidence) {
    case 'matched': return model;
    case 'different': return requested + (servedModel ? 'served ' + servedModel : 'provider reported a different model');
    case 'unknown': return requested + 'served model unknown';
    case 'conflicting': return requested + 'conflicting model IDs';
  }
}

function costCoverage(steps: Step[], attempts: number) {
  const priced = steps.flatMap(step => step.listPriceMicroUsd === null ? [] : [step.listPriceMicroUsd]);
  return { pricedAttempts: priced.length, unknownAttempts: attempts - priced.length,
    knownListPriceMicroUsd: priced.length ? priced.reduce((sum, value) => sum + value, 0) : null };
}

function priceText({ knownListPriceMicroUsd, pricedAttempts, unknownAttempts }: ReturnType<typeof costCoverage>) {
  if (knownListPriceMicroUsd === null) return unknownAttempts ? 'cost unknown' : 'no routed charges recorded';
  const estimate = 'estimated list price $' + (knownListPriceMicroUsd / 1e6).toFixed(6);
  return unknownAttempts ? 'total unknown  ·  ' + estimate + ' for ' + pricedAttempts + '/' + (pricedAttempts + unknownAttempts) + ' attempts' : estimate;
}

function checkLines(checks: CheckResult[], contract?: ReturnType<typeof loadContract>) {
  return checks.flatMap((check, index) => {
    const action = nextCheckAction(check, index, contract);
    return ['  ' + check.grade.toUpperCase() + '  ' + check.id + '  ·  ' + check.elapsedMs + ' ms'
      + (check.grade === 'pass' ? '' : check.exit !== null ? '  ·  exit ' + check.exit : '  ·  no exit status'),
      ...(action ? ['    ' + action] : [])];
  });
}

type Verification = Awaited<ReturnType<typeof verifyContract>>;

function receiptText(report: ReturnType<typeof summarize>, changes: WorkspaceComparison, contract?: ReturnType<typeof loadContract>, initial?: Verification) {
  const money = (amount: number) => '$' + (amount / 1e6).toFixed(6);
  const retry = report.recovery?.status === 'retried' ? report.recovery : null;
  const summary = recoveryText(report.recovery);
  if (retry) {
    const calls = report.dispatches - retry.afterDispatches;
    const price = costCoverage(report.steps.filter(step => step.sequence > retry.afterDispatches), calls);
    summary.push('  Retry added ' + calls + ' provider call' + (calls === 1 ? '' : 's') + '  ·  ' +
      (report.elapsedMs - retry.afterElapsedMs) + ' ms  ·  ' + priceText(price));
  }
  return [
    'PHANTOM  ·  ' + report.verdict.toUpperCase() + '  ·  ' + report.checkStatus,
    ...(initial ? ['  Before OpenCode  ·  ' + initial.checkStatus] : []),
    ...summary,
    ...(report.budget ? ['  Model limit ' + money(report.budget.capMicroUsd) + '  ·  estimated ' + money(report.budget.accountedMicroUsd)
      + '  ·  reserved ' + money(report.budget.reservedMicroUsd)
      + '  ·  remaining ' + money(report.budget.remainingMicroUsd)] : []),
    ...(report.budget?.reservedMicroUsd ? ['  Reserved amounts cover unconfirmed charges.'] : []),
    ...checkLines(report.checks ?? [], contract),
    ...(report.unresolved?.length ? ['  Unresolved  ' + report.unresolved.join(', ')] : []),
    '  OpenCode ' + report.agentStatus + '  ·  ' + report.dispatches + ' provider attempt' + (report.dispatches === 1 ? '' : 's')
      + '  ·  ' + report.elapsedMs + ' ms  ·  ' + priceText(report.costCoverage),
    ...report.steps.map(step => '  ' + (step.kind === 'primary' ? step.worker : step.kind) + '  ' + (step.target === 'standard' ? 'Standard' : 'Frontier') + '  ' + modelLabel(step) + '  ·  ' + step.reason
      + (step.editFailures ? ' · ' + step.editFailures + ' failed edit' + (step.editFailures === 1 ? '' : 's') + ' in context' : '')
      + (step.typeCheck ? ' · TypeScript ' + step.typeCheck.state + ' · errors ' +
        (step.typeCheck.previousErrors === undefined ? '' : step.typeCheck.previousErrors + ' → ') + step.typeCheck.errors : '')
      + (step.picked === step.target ? '' : ' (fallback from ' + step.picked + ')') + (step.outcome === 'ok' ? '' : '  ·  ' + step.outcome)),
    ...(report.tokens ? ['  Tokens  ' + report.tokens.in + ' in  ·  ' + report.tokens.out + ' out'] : ['  Token usage incomplete']),
    ...workspaceLines(changes),
    ...(report.limit ? [report.limit === 'interrupt' ? '  Interrupted.'
      : report.limit === 'checkpoint' ? '  PHANTOM could not update the checkpoint. Further calls stopped. Check the saved amounts before retrying.'
      : report.limit === 'unpriced' ? '  Stopped before a call without a reliable price. See phantom task --help.'
      : report.limit === 'spending' ? '  Stopped before the next call. Its maximum price exceeds the remaining budget.'
      : '  Stopped at the ' + report.limit + ' limit.'] : []),
    ...(!report.routed ? [retry ? '  No successful main request during the retry.' : '  No successful main request observed. Routing unverified.'] : []),
    ...(report.limit ? [
      '  Review the current files. PHANTOM left any edits in place.',
      ...(contract ? ['  Recheck without starting a model with phantom task --contract FILE --check-only.'] : []),
    ] : report.verdict === 'unknown' ? ['  Verify the work before accepting it.'] : []),
  ].join('\n') + '\n';
}

function routedMain(steps: Step[], after = 0) {
  return steps.some(s => s.sequence > after && s.worker === 'Main' && s.outcome === 'ok' && s.kind === 'primary');
}

function summarize(taskId: string, steps: Step[], dispatches: number, checkExit: number | null, requested: boolean,
  agentExit: number, limit: string | null, elapsedMs: number, changes: WorkspaceComparison, protectedCheck?: ProtectedCheck,
  evidence?: Awaited<ReturnType<typeof verifyContract>>, recovery?: RecoveryReceipt, budget?: BudgetReceipt) {
  const grade: CheckResult['grade'] = evidence?.grade ?? (checkExit === null ? 'unknown' : checkExit === 0 ? 'pass' : 'fail');
  const verified = grade !== 'unknown';
  const routed = routedMain(steps, recovery?.status === 'retried' ? recovery.afterDispatches : 0);
  const verdict = grade === 'fail' ? 'failed' : !verified || agentExit !== 0 || limit || !routed ? 'unknown' : 'verified';
  const complete = dispatches > 0 && dispatches === steps.length;
  const costs = costCoverage(steps, dispatches);
  return {
    version: evidence ? 3 : 2, taskId, agent: 'opencode', agentExit, agentStatus: agentExit ? 'interrupted or failed' : 'exited normally',
    checkExit, checkStatus: protectedCheck?.status === 'changed' ? 'check files changed or unavailable' :
      !requested ? 'no check supplied' : !verified ? 'check unavailable' : checkExit === 0 ? 'check passed' : 'check failed',
    ...(protectedCheck && { protectedCheck }),
    ...evidence,
    ...(recovery && { recovery }),
    ...(budget && { budget }),
    grade, verdict, routed,
    changedPaths: changes.state === 'observed' ? changes.count : null,
    workspace: changes.state === 'observed' ? changes.summary : changes,
    elapsedMs, limit, dispatches,
    coverage: coverage(steps, dispatches),
    tokens: complete && steps.every(s => s.tokens !== null)
      ? steps.reduce((total, s) => ({ in: total.in + s.tokens!.in, out: total.out + s.tokens!.out }), { in: 0, out: 0 }) : null,
    costCoverage: costs,
    listPriceMicroUsd: costs.unknownAttempts ? null : costs.knownListPriceMicroUsd,
    steps: steps.toSorted((a, b) => a.sequence - b.sequence),
  };
}

export async function taskCommand(input: CommandInput, launch: (command: CommandInput) => Promise<number>) {
  const { env, io } = input;
  if (input.argv[1] === '--review') return reviewCommand(input);
  if (input.argv[1] === '--status' || input.argv[1] === '--abandon') return checkpointCommand(input);
  const recovering = input.argv[1] === '--recover';
  if (recovering && (!taskIdPattern.test(input.argv[2]) || input.argv[3] !== '--contract' || !input.argv[4] ||
    input.argv.slice(5).some(value => !/^(--json|--table|--timeout-seconds(?:=\d+)?|\d+)$/.test(value)))) usage();
  const args = recovering ? ['task', ...input.argv.slice(3), '--check-only'] : input.argv;
  const { goal, contract, check, mode, retry, retryTier, protectedFiles, reviewFiles, checkpoint, json, maxRequests, seconds, capMicroUsd } = options(args);
  const budget = capMicroUsd === undefined ? undefined : taskBudget(capMicroUsd);
  const started = performance.now();
  const elapsedMs = () => Math.round(performance.now() - started);
  const deadline = seconds ? started + seconds * 1000 : Infinity;
  const taskId = recovering ? input.argv[2] : randomUUID();
  const track = checkpoint || recovering ? (pid: number) => checkpointChild(env, taskId, pid) : undefined;
  let journal: ReturnType<typeof beginCheckpoint> | undefined;
  const catalog = loadCatalog(env);
  const steps: Step[] = [];
  const reported = new Set<number>();
  const controller = new AbortController();
  let dispatches = 0;
  let limit: string | null = null;
  const stop = (reason: string) => {
    limit ??= reason;
    controller.abort();
  };
  const interrupted = () => stop('interrupt');
  const stopped = () => {
    if (performance.now() >= deadline) stop('time');
    return controller.signal.aborted;
  };
  const timer = seconds ? setTimeout(() => stop('time'), Math.max(0, Math.ceil(deadline - performance.now()))) : undefined;
  const mayRoute = () => {
    if (stopped()) return false;
    if (maxRequests && dispatches >= maxRequests) stop('request');
    return !controller.signal.aborted;
  };
  const task: TaskSession = {
    signal: controller.signal,
    contract: Boolean(contract),
    mayRoute,
    quote: budget && ((...args) => quoteChat(catalog, ...args)),
    admit(quote) {
      if (!mayRoute()) return null;
      const refusal = budget?.reserve(dispatches + 1, quote);
      if (refusal) {
        stop(refusal);
        return null;
      }
      if (journal && !journal.admit(budget?.snapshot())) {
        budget?.cancelUnsent(dispatches + 1);
        stop('checkpoint');
        return null;
      }
      return ++dispatches;
    },
    async start(bin, args, childEnv) {
      if (stopped()) return 1;
      return (await runProcess(bin, args, childEnv, json, controller.signal, track)) ?? 1;
    },
    record(sequence, record, target, worker, kind, provider, editFailures, observedModel, typeCheck) {
      if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > dispatches || reported.has(sequence)) return;
      reported.add(sequence);
      const { picked, tokens, outcome, ms } = record;
      const modelEvidence = identifyModel(record.model, observedModel);
      const servedModel = observedModel && (modelEvidence === 'matched' || findModel(catalog, provider, observedModel))
        ? shown(observedModel) : null;
      const price = findModel(catalog, provider, record.model)?.price;
      const estimate = budget ? budget.settle(sequence, record, observedModel)
        : tokens && price && !price.varies && outcome === 'ok' && modelEvidence === 'matched'
          && (!record.execution || (record.execution.completion === 'complete' && record.execution.service !== 'other'))
        ? Math.ceil(tokens.in * price.inputPerMillion + tokens.out * price.outputPerMillion) : null;
      steps.push({ sequence, attemptId: taskId + ':' + sequence, status: record.status, heldRequests: record.held_requests ?? null,
        ...(record.execution && { execution: record.execution }),
        ...(typeCheck && { typeCheck }),
        requestId: record.id, editFailures, worker, kind: kind ?? 'unknown', picked, target, model: shown(record.model), servedModel, modelEvidence, outcome, ms, tokens,
        reason: record.reason === 'router:override' ? 'routing override' : whyInWords({ tier: picked, reason: record.reason }, 'routing policy'), listPriceMicroUsd: estimate });
      if (journal && !journal.record(estimate, budget?.snapshot())) stop('checkpoint');
    },
  };
  process.on('SIGINT', interrupted);
  process.on('SIGTERM', interrupted);
  process.on('SIGHUP', interrupted);
  try {
    const guard = await protectCheck(protectedFiles, stopped);
    contract?.confirm();
    const history: CheckHistory | undefined = mode === 'check-first' ? new Map() : undefined;
    const verify = contract ? (prepare?: Parameters<typeof verifyContract>[4]) => verifyContract(contract, guard, stopped,
      ([program, ...args]) => runProcess(program, args, checkEnv(env), true, controller.signal, track), prepare, history) : undefined;
    if ((checkpoint || recovering) && !guard) die('Could not capture the trusted checks.', 'checkpoint_unavailable', 2);
    if (recovering) {
      if (!contract || !guard || !verify) usage();
      return await checkpointCommand(input, { verifier: guard.revisionWithIdentity(), files: contract.files, verify, stopped });
    }
    if (checkpoint && guard) {
      journal = beginCheckpoint(env, taskId, guard.revisionWithIdentity(), budget?.snapshot());
      io.stderr('  Checkpoint  ·  phantom task --status ' + taskId + '\n');
    }
    const initial = mode ? await verify?.() : undefined;
    if (initial && (mode === 'check-only' || initial.grade !== 'fail' || initial.checks.some(c => c.grade === 'unknown') || stopped())) {
      const verdict = stopped() || initial.checks.some(c => c.grade === 'unknown') ? 'unknown' : initial.grade === 'pass' ? 'passed' : 'failed';
      const saved = journal?.finish(verdict === 'unknown' ? undefined : initial);
      const report = {
        version: 4, mode, taskId, agent: null, agentExit: null, routed: false, verdict, ...initial,
        ...(saved && { checkpoint: saved }),
        checkExit: null, protectedCheck: guard?.result, elapsedMs: elapsedMs(), limit, dispatches: 0,
        listPriceMicroUsd: 0, ...(budget && { budget: budget.snapshot() }), steps: [], coverage: coverage([], 0),
      };
      const title = verdict === 'passed' ? 'Checks already pass' : verdict === 'failed' ? 'Checks failed' : 'Review needed';
      io.stdout(json ? JSON.stringify(report) + '\n' : [
        'PHANTOM  ·  ' + title + '  ·  0 model calls',
        ...(saved ? ['  Checkpoint ' + saved] : []),
        '  ' + (limit === 'time' ? 'Time limit reached' : limit === 'interrupt' ? 'Interrupted' : initial.checkStatus),
        ...checkLines(initial.checks, contract),
      ].join('\n') + '\n');
      return verdict === 'passed' ? 0 : verdict === 'failed' ? 1 : 2;
    }
    if (retry && contract && verify) {
      task.recovery = taskRecovery(contract, verify, elapsedMs, () => ({
        dispatches, routed: steps.length === dispatches && routedMain(steps),
        exhausted: maxRequests !== undefined && dispatches >= maxRequests,
      }), retryTier);
    }
    const snapshotWorkspace = () => workspaceSnapshot(checkEnv(env), deadline, controller.signal);
    const before = stopped() ? null : await snapshotWorkspace();
    if (!stopped()) await io.onTaskStart?.(taskId);
    const prompt = initial && contract ? contract.prompt(initial.checks) : goal;
    const agentExit = stopped() ? 1 : await launch({ ...input, task, argv: ['opencode', '--', 'run', prompt], subcommand: undefined });
    const changes = compareWorkspace(before, before ? await snapshotWorkspace() : null);
    const snapshot = reviewFiles.length && !agentExit && !stopped() ? await watchReview(reviewFiles, stopped) : undefined;
    let checkExit = null;
    if (check.length && !stopped() && (!guard || await guard.matches())) {
      checkExit = await runProcess(check[0], check.slice(1), checkEnv(env), json, controller.signal);
      if (guard && !(await guard.matches())) checkExit = null;
    }
    if (stopped()) checkExit = null;
    const recovery = task.recovery?.finish(stopped());
    const evidence = recovery?.evidence ?? await verify?.();
    const revision = await snapshot?.();
    const report = summarize(taskId, steps, dispatches, checkExit, Boolean(check.length), agentExit, limit,
      elapsedMs(), changes, guard?.result, evidence, recovery?.report, budget?.snapshot());
    const review = openReview(env, taskId, report.grade, reviewFiles, report.routed && !limit ? revision : undefined);
    const saved = journal?.finish(!limit && !agentExit && report.routed && steps.length === dispatches ? evidence : undefined);
    const receipt = { ...report, ...(initial && { version: 4, mode, initialCheck: initial }), ...(review && { review }), ...(saved && { checkpoint: saved }) };
    const hint = !review ? '' : review.state === 'pending' ? '  Review pending  ·  phantom task --review ' + taskId + '\n'
      : '  Review unavailable. Check the task, named files and local state.\n';
    const status = saved ? '  Checkpoint ' + saved + '  ·  phantom task --status ' + taskId + '\n' : '';
    io.stdout(json ? JSON.stringify(receipt) + '\n' : receiptText(report, changes, contract, initial) + hint + status);
    return report.verdict === 'unknown' ? 2 : report.verdict === 'failed' ? 1 : 0;
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', interrupted);
    process.off('SIGTERM', interrupted);
    process.off('SIGHUP', interrupted);
    journal?.close();
  }
}
