import { writeLocalConfig, type LocalConfig } from '../../src/local/config.mts';
import { readWorkspace } from '../../src/workspace/data.mts';
import type { Effect, KeyPress, NamedKey, WorkspaceState } from '../../src/workspace/state.mts';
import { startState, step } from '../../src/workspace/step.mts';
import { tenv, type Env } from '../helpers/env.ts';

export const PLANS: LocalConfig = {
  log: true,
  sensitivity: 'balanced',
  improveAiModel: false,
  accounts: {
    zai: { provider: 'zai-coding-plan', signIn: { from: 'env', name: 'ZAI_API_KEY' }, host: null },
    gateway: { provider: 'vercel', signIn: { from: 'env', name: 'AI_GATEWAY_API_KEY' }, host: null },
  },
  tiers: {
    standard: { account: 'zai', model: 'glm-5.4' },
    frontier: { account: 'gateway', model: 'anthropic/claude-sonnet-5.5' },
  },
};

export const SAVED_KEYS: LocalConfig = {
  ...PLANS,
  accounts: {
    zai: { provider: 'zai-coding-plan', signIn: { from: 'saved' }, host: null },
    gateway: { provider: 'vercel', signIn: { from: 'saved' }, host: null },
  },
};

export function plansEnv(extra: Env = {}, config: LocalConfig = PLANS): Env {
  const env = tenv({ NO_COLOR: '1', ZAI_API_KEY: 'planted-zai-placeholder', ...extra });
  writeLocalConfig(env, config);
  return env;
}

export const INSTALLED = (bin: string) => bin === 'pi' || bin === 'claude';

export function opened(env: Env, size = { columns: 120, rows: 40 }): WorkspaceState {
  return startState(readWorkspace(env, INSTALLED), size);
}

export type Press = NamedKey | { text: string };

export function press(state: WorkspaceState, keys: Press[]): { state: WorkspaceState; effects: Effect[] } {
  const effects: Effect[] = [];
  for (const key of keys) {
    const next = step(state, typeof key === 'string' ? ({ key } as KeyPress) : key);
    state = next.state;
    if (next.effect.type !== 'none') effects.push(next.effect);
  }
  return { state, effects };
}
