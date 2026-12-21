import type { CheckResult, loadContract, verifyContract } from './task-contract.mts';
import type { Tier } from '../local/config.mts';

const skipped = {
  'unverified': 'a check or file could not be verified',
  'no-session': 'the original OpenCode session could not be confirmed',
  'agent-failed': 'OpenCode did not finish a routed attempt',
  'request-limit': 'the request limit was reached',
  'preflight': 'OpenCode could not confirm the session folder and routing settings',
};

export type RecoveryReceipt =
  | { status: 'not-needed' }
  | { status: 'skipped'; reason: keyof typeof skipped }
  | { status: 'retried'; requestedTier?: Tier; afterDispatches: number; afterElapsedMs: number; checks: CheckResult[]; resultRevision: string };

export function recoveryText(recovery?: RecoveryReceipt) {
  if (!recovery || recovery.status === 'not-needed') return [];
  if (recovery.status === 'skipped') return ['  Retry skipped  ·  ' + skipped[recovery.reason]];
  const tier = recovery.requestedTier === 'frontier' ? '  ·  Frontier requested' : recovery.requestedTier === 'standard' ? '  ·  Standard requested' : '';
  return ['  Retried once  ·  First attempt failed  ' + recovery.checks.filter(c => c.grade === 'fail').map(c => c.id).join(', ') + tier];
}

type Verification = Awaited<ReturnType<typeof verifyContract>>;
type Verify = (prepareRetry?: Parameters<typeof verifyContract>[4]) => Promise<Verification>;

export function taskRecovery(contract: ReturnType<typeof loadContract>, verify: Verify, elapsedMs: () => number,
  state: () => { dispatches: number; routed: boolean; exhausted: boolean }, requestedTier?: Tier) {
  let session: string | null | undefined;
  let first: Verification | undefined;
  let report: RecoveryReceipt | undefined;
  let started = false;
  return {
    get requestedTier() {
      return report?.status === 'retried' ? report.requestedTier : undefined;
    },
    round(): 1 | 2 | null {
      if (!started) return 1;
      return report?.status === 'retried' ? 2 : null;
    },
    observe(id: string | null) {
      if (started) return session !== null && session !== undefined && session === id;
      if (!id || !/^ses_[a-zA-Z0-9_-]{1,124}$/.test(id) || (session !== undefined && session !== id)) session = null;
      else session = id;
      return true;
    },
    async next(exit: number, preflight: (args: string[]) => Promise<void>): Promise<string[] | null> {
      if (started) return null;
      started = true;
      const { dispatches, routed, exhausted } = state();
      let args: string[] | null = null;
      let afterElapsedMs = 0;
      let reason: keyof typeof skipped = 'unverified';
      first = await verify(async checks => {
        if (exit || !routed) { reason = 'agent-failed'; return; }
        if (exhausted) { reason = 'request-limit'; return; }
        if (!session) { reason = 'no-session'; return; }
        afterElapsedMs = elapsedMs();
        const failed = contract.criteria.flatMap(({ criterion, failureHints }, i) => {
          const { grade, exit } = checks[i];
          if (grade !== 'fail' || exit === null) return [];
          const hint = failureHints.get(exit);
          return ['- ' + criterion + (hint ? '\n  ' + hint : '')];
        });
        const prompt = ['Continue the same task from the current edits. The following acceptance criteria failed.',
          ...failed,
          'Keep the passing behavior intact. Correct the remaining work without changing the checks.'].join('\n');
        const resume = ['run', '--session', session, prompt];
        try {
          await preflight(resume);
          args = resume;
        } catch {
          reason = 'preflight';
        }
      });
      if (first.grade === 'pass') report = { status: 'not-needed' };
      else if (!args || first.issue || !first.resultRevision) report = { status: 'skipped', reason: first.issue ? 'unverified' : reason };
      else {
        report = { status: 'retried', ...(requestedTier && { requestedTier }), afterDispatches: dispatches, afterElapsedMs, checks: first.checks, resultRevision: first.resultRevision };
        return args;
      }
      return null;
    },
    finish(stopped: boolean): { report: RecoveryReceipt; evidence?: Verification } {
      if (report?.status === 'retried') return { report };
      if (!report || stopped) return { report: { status: 'skipped', reason: 'unverified' } };
      return { report, evidence: first };
    },
  };
}
