import { createHash } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { stateDir, writePrivate, type Env } from '../core/state.mts';
import type { Outcome } from './request-log.mts';
import type { Tier } from './config.mts';

const categories = ['tests', 'build', 'types', 'lint'] as const;
type Category = typeof categories[number];
type Sample = { time: number; category: Category; failed: boolean };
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

export function createProjectLearning(env: Env, scope: string, warn: (line: string) => void, now = Date.now()) {
  const file = path.join(stateDir(env), 'learning', digest(scope) + '.json');
  function read(): Sample[] {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return [];
    if (!info.isFile() || info.size > 16384) throw Error();
    const rows: Sample[] = JSON.parse(readFileSync(file, 'utf8'));
    return rows.filter((row) => categories.includes(row?.category) && typeof row.failed === 'boolean'
      && Number.isSafeInteger(row.time) && row.time >= now - 30 * 86400000)
      .map(({ time, category, failed }) => ({ time, category, failed }));
  }
  let history: Sample[] = [];
  let disabled = false;
  try {
    history = read().filter((row) => row.time <= now);
  } catch {
    disabled = true;
    warn('Project learning is unavailable. Using the saved preset.');
  }
  const checks = new Map<string, { check: Check; standard: boolean }>();
  const observed = new Set<string>();
  const results = new Map<Category, boolean>();
  return {
    observe(task: string | null, messages: unknown, shellExit?: { id: string; code: number }) {
      if (!task || disabled) return;
      const check = latestCheck(messages, shellExit);
      const previous = checks.get(task);
      if (check && previous?.check.id !== check.id) {
        const identity = JSON.stringify([task, check.id]);
        if (observed.has(identity)) return;
        if (observed.size >= 512) observed.delete(observed.values().next().value!);
        observed.add(identity);
        if (previous?.standard && previous.check.key === check.key && !results.has(check.category)) results.set(check.category, check.failed);
        checks.delete(task);
        if (check.failed) checks.set(task, { check, standard: false });
        if (checks.size > 128) checks.delete(checks.keys().next().value!);
      }
      const pending = checks.get(task);
      if (!pending) return;
      const recent = check?.failed ? history.filter((row) => row.category === check.category).slice(-8) : [];
      const misses = recent.filter((row) => row.failed).length;
      return {
        adjustment: check?.failed && misses >= 3 && misses / recent.length >= 0.6
          ? `More Frontier · ${check.category} failed again in ${misses}/${recent.length} Standard runs`
          : undefined,
        completed(tier: Tier, outcome: Outcome) {
          if (checks.get(task) !== pending) return;
          if (tier === 'standard' && outcome === 'ok') pending.standard = true;
          else checks.delete(task);
        },
      };
    },
    save() {
      if (disabled || !results.size) return;
      try {
        const samples = [...results].map(([category, failed]) => ({ time: now, category, failed }));
        writePrivate(env, file, JSON.stringify([...read(), ...samples].slice(-128)));
        results.clear();
      } catch {
        warn('Could not save project learning. Your routing settings are unchanged.');
      }
    },
  };
}
