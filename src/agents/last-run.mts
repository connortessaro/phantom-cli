import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { stateDir, writePrivate, type Env } from '../core/state.mts';

export type LastAgentRun = { agent: string; startedAt: Date };

export function lastAgentRunPath(env: Env): string {
  return path.join(stateDir(env), 'local', 'last-agent.json');
}

export function rememberAgentRun(env: Env, agent: string, startedAt: Date): void {
  writePrivate(env, lastAgentRunPath(env), JSON.stringify({ agent, started_at: startedAt.toISOString() }) + '\n');
}

export function readLastAgentRun(env: Env): LastAgentRun | null {
  const file = lastAgentRunPath(env);
  if (!existsSync(file)) return null;
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const { agent, started_at } = (saved ?? {}) as { agent?: unknown; started_at?: unknown };
  if (typeof agent !== 'string' || typeof started_at !== 'string') return null;
  const startedAt = new Date(started_at);
  return Number.isNaN(startedAt.getTime()) ? null : { agent, startedAt };
}
