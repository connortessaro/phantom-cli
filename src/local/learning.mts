import { createHash } from 'node:crypto';
import type { Agent } from '../agents/command.mts';
import { isObject, type Json } from './chat-answer.mts';
import type { Env } from '../core/state.mts';
import { learningStore, repeatedChecks, type LearningScope, type Category } from './learning-store.mts';
import type { Outcome } from './request-log.mts';
import type { Tier } from './config.mts';

type Check = { agent: Agent; category: Category; key: string; id: string; failed: boolean | null; shellExitCode?: number };
type Exit = { id: string; code: number };
type Signal = Exit & { tool?: 'Bash' | 'bash' };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function shellSignal(agent: Agent | undefined, version: string | undefined, raw: Json, headers: Headers, openCode?: Exit): Signal | null | undefined {
  if (agent === 'codex') return undefined;
  if (agent === 'opencode') return openCode ?? null;
  if (agent === 'pi' && version === '1.7.0') {
    const match = /^([\w-]{1,128}):([01])$/.exec(headers.get('x-phantom-pi-check-exit') ?? '');
    return match ? { id: match[1], code: Number(match[2]), tool: 'bash' } : null;
  }
  if (agent !== 'claude' || version !== '2.1.353' || !Array.isArray(raw.messages)) return null;
  const last = raw.messages.at(-1);
  if (!isObject(last) || last.role !== 'user' || !Array.isArray(last.content) ||
    !last.content.every(item => isObject(item) && item.type === 'tool_result')) return null;
  const item = last.content.at(-1);
  if (!isObject(item) || item.type !== 'tool_result' || typeof item.tool_use_id !== 'string') return null;
  const content = Array.isArray(item.content) ? item.content[0]?.text : item.content;
  if (item.is_error === false && typeof content === 'string' && !/^Command running in background/i.test(content))
    return { id: item.tool_use_id, code: 0, tool: 'Bash' };
  if (item.is_error === true && typeof content === 'string' && /^Exit code 1(?:\r?\n|$)/.test(content))
    return { id: item.tool_use_id, code: 1, tool: 'Bash' };
  return null;
}

function singleStep(messages: unknown, signal: Signal | null | undefined, priorId?: string) {
  if (!Array.isArray(messages) || messages.at(-1)?.role !== 'tool' || messages.at(-2)?.role !== 'tool') return messages;
  if (signal?.tool !== 'Bash' || !priorId || messages.at(-2).tool_call_id !== priorId) return null;
  const index = messages.findLastIndex(message => message?.role !== 'tool');
  const assistant = messages[index];
  const calls = assistant?.tool_calls;
  if (assistant?.role !== 'assistant' || !Array.isArray(calls) || calls.length !== messages.length - index - 1 ||
    calls.some((call, n) => !call?.id || call.id !== messages[index + 1 + n].tool_call_id) ||
    new Set(calls.map(call => call.id)).size !== calls.length) return null;
  return [{ role: 'assistant', tool_calls: [calls.at(-1)] }, messages.at(-1)];
}

export function latestCheck(messages: unknown, signal?: Signal | null): Check | undefined {
  if (!Array.isArray(messages)) return;
  const result = messages.at(-1);
  const assistant = messages.at(-2);
  if (result?.role !== 'tool' || assistant?.role !== 'assistant' || assistant.tool_calls?.length !== 1) return;
  const call = assistant.tool_calls[0];
  if (typeof call?.id !== 'string' || !call.id || call.id !== result.tool_call_id || typeof call.function?.arguments !== 'string') return;
  const tool = call.function.name;
  const agent = tool === 'shell' ? 'opencode' : tool === 'Bash' ? 'claude' : tool === 'bash' ? 'pi'
    : tool === 'exec_command' || tool === 'shell_command' ? 'codex' : null;
  if (!agent) return;
  try {
    const args = JSON.parse(call.function.arguments);
    if (args.run_in_background === true) return;
    const command = args.cmd ?? args.command;
    if (typeof command !== 'string' || /[;&|`$<>\r\n]/.test(command) || /^\s*test(?:\s|$)/.test(command)) return;
    const name = command.trim().replace(/^(?:(?:pnpm|npm|bun|yarn)(?: run)?|cargo|go|python3? -m|npx)\s+/, '').split(/\s+/)[0];
    const category = /^(test|pytest|vitest|jest)$/.test(name) ? 'tests'
      : /^(build|compile)$/.test(name) ? 'build'
      : /^(typecheck|tsc|check)$/.test(name) ? 'types'
      : /^(lint|eslint|clippy)$/.test(name) ? 'lint' : null;
    if (!category) return;
    const exit = signal && signal.id === call.id && (signal.tool ?? 'shell') === tool ? signal.code
      : signal === undefined && agent === 'codex' && typeof result.content === 'string'
        ? Number(/^(?:Chunk ID: [\w-]+\n)?(?:Wall time: [\d.]+ seconds\n)?(?:Process exited with code |Exit code: )([01])(?:\r?\n|$)/.exec(result.content)?.[1])
        : undefined;
    return {
      agent, category, key: digest(JSON.stringify([agent, command, args.workdir ?? args.cwd ?? null])),
      id: call.id, failed: exit === 0 ? false : exit === 1 ? true : null,
      ...(agent === 'opencode' && exit !== undefined && { shellExitCode: exit }),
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
  const results = new Map<Category, { agent: Agent; time: number; failed: boolean; conditions?: string }>();
  return {
    observe(task: string | null, messages: unknown, signal?: Signal | null, conditions?: string | null) {
      if (!task || !session?.enabled) return;
      if (conditions === null || checks.get(task)?.conditions !== conditions) checks.delete(task);
      if (conditions === null) return;
      const previous = checks.get(task);
      const step = singleStep(messages, signal, previous?.check.id);
      const check = latestCheck(step, signal);
      if (step === null || check?.failed === null) {
        checks.delete(task);
        return;
      }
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
      if (check && previous?.check.id !== check.id) {
        const identity = JSON.stringify([task, check.id]);
        if (observed.has(identity)) return;
        if (observed.size >= 512) observed.delete(observed.values().next().value!);
        observed.add(identity);
        if (previous?.standard && previous.check.key === check.key && !results.has(check.category)) {
          results.set(check.category, { agent: check.agent, time: currentTime(), failed: check.failed, conditions });
        }
        checks.delete(task);
        if (check.failed) checks.set(task, { check, standard: false, conditions });
        if (checks.size > 128) checks.delete(checks.keys().next().value!);
      }
      const pending = checks.get(task);
      if (!pending) return;
      const counts = check?.failed ? repeatedChecks(session.samples.filter(row => row.agent === check.agent && row.conditions === conditions), check.category, currentTime()) : undefined;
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
