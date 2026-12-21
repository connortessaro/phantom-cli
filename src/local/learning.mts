import { createHash } from 'node:crypto';
import type { Env } from '../core/state.mts';
import { learningStore, repeatedChecks, type LearningScope, type Category } from './learning-store.mts';
import type { Outcome } from './request-log.mts';
import type { Tier } from './config.mts';

type Check = { category: Category; key: string; id: string; failed: boolean; shellExitCode?: number };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function latestCheck(messages: unknown, shellExit?: { id: string; code: number }): Check | undefined {
  if (!Array.isArray(messages)) return;
  const result = messages.at(-1);
  const assistant = messages.at(-2);
  if (result?.role !== 'tool' || assistant?.role !== 'assistant' || assistant.tool_calls?.length !== 1) return;
  const call = assistant.tool_calls[0];
  if (!call?.id || call.id !== result.tool_call_id || typeof call.function?.arguments !== 'string') return;
  const tool = call.function.name;
  const exit = tool === 'shell' && shellExit?.id === call.id ? shellExit?.code
    : ['exec_command', 'bash', 'Bash', 'shell_command'].includes(tool) && typeof result.content === 'string'
      ? /^(?:Chunk ID: [\w-]+\n)?(?:Wall time: [\d.]+ seconds\n)?(?:Process exited with code |Exit code: )(\d+)\b/i.exec(result.content)?.[1]
      : undefined;
  if (exit === undefined) return;
  try {
    const args = JSON.parse(call.function.arguments);
    const command = args.cmd ?? args.command;
    if (typeof command !== 'string' || /[;&|`$<>\r\n]/.test(command)) return;
    const name = command.trim().replace(/^(?:(?:pnpm|npm|bun|yarn)(?: run)?|cargo|go|python3? -m|npx)\s+/, '').split(/\s+/)[0];
    const category = /^(test|pytest|vitest|jest)$/.test(name) ? 'tests'
      : /^(build|compile)$/.test(name) ? 'build'
      : /^(typecheck|tsc|check)$/.test(name) ? 'types'
      : /^(lint|eslint|clippy)$/.test(name) ? 'lint' : null;
    if (!category) return;
    return {
      category, key: digest(JSON.stringify([command, args.workdir ?? args.cwd ?? null])),
      id: call.id, failed: Number(exit) !== 0, shellExitCode: tool === 'shell' ? Number(exit) : undefined,
    };
  } catch {
    return;
  }
}

export function createProjectLearning(env: Env, scope: LearningScope, warn: (line: string) => void, now?: number) {
  const store = learningStore(env, scope);
  const currentTime = () => now ?? Date.now();
  let session: ReturnType<typeof store.session> | undefined;
  function unavailable() {
    session = undefined;
    warn('Project learning is unavailable. Using the saved preset.');
  }
  try {
    session = store.session(currentTime());
  } catch {
    unavailable();
  }
  const checks = new Map<string, { check: Check; standard: boolean; conditions?: string }>();
  const observed = new Set<string>();
  const results = new Map<Category, { time: number; failed: boolean; conditions?: string }>();
  return {
    observe(task: string | null, messages: unknown, shellExit?: { id: string; code: number }, conditions?: string | null) {
      if (!task || !session?.enabled) return;
      if (conditions === null || checks.get(task)?.conditions !== conditions) checks.delete(task);
      if (conditions === null) return;
      const check = latestCheck(messages, shellExit);
      if (check) {
        try {
          if (!store.active(session.revision, currentTime())) {
            session = undefined;
            return;
          }
        } catch {
          unavailable();
          return;
        }
      }
      const previous = checks.get(task);
      if (check && previous?.check.id !== check.id) {
        const identity = JSON.stringify([task, check.id]);
        if (observed.has(identity)) return;
        if (observed.size >= 512) observed.delete(observed.values().next().value!);
        observed.add(identity);
        if (previous?.standard && previous.check.key === check.key && !results.has(check.category)) {
          results.set(check.category, { time: currentTime(), failed: check.failed, conditions });
        }
        checks.delete(task);
        if (check.failed) checks.set(task, { check, standard: false, conditions });
        if (checks.size > 128) checks.delete(checks.keys().next().value!);
      }
      const pending = checks.get(task);
      if (!pending) return;
      const counts = check?.failed ? repeatedChecks(session.samples.filter(row => row.conditions === conditions), check.category, currentTime()) : undefined;
      return {
        adjustment: check && counts?.favorsFrontier
          ? `More Frontier · ${check.category} failed again in ${counts.failedAgain}/${counts.recent} Standard runs`
          : undefined,
        completed(tier: Tier, outcome: Outcome, servedConditions?: string | null) {
          if (checks.get(task) !== pending) return;
          if (tier === 'standard' && outcome === 'ok' && servedConditions === pending.conditions) pending.standard = true;
          else checks.delete(task);
        },
      };
    },
    save() {
      if (!session?.enabled || !results.size) return;
      try {
        store.save(session.revision, results, currentTime());
        results.clear();
      } catch {
        warn('Could not save project learning. Your routing settings are unchanged.');
      }
    },
  };
}
