import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { stateDir, writePrivate, type Env } from '../core/state.mts';

const marker = (env: Env, name: 'off' | 'paused') => path.join(stateDir(env), name);

export type RoutingMode = 'on' | 'paused' | 'off';
export type RoutingAction = 'on' | 'off' | 'pause' | 'resume';

export function routingMode(env: Env): RoutingMode {
  if (existsSync(marker(env, 'off'))) return 'off';
  return existsSync(marker(env, 'paused')) ? 'paused' : 'on';
}

export function changeRoutingMode(env: Env, action: RoutingAction): RoutingMode {
  if (action === 'pause') writePrivate(env, marker(env, 'paused'), 'paused\n');
  if (action === 'off') writePrivate(env, marker(env, 'off'), 'off\n');
  if (action === 'on' || action === 'resume') rmSync(marker(env, 'paused'), { force: true });
  if (action === 'on') rmSync(marker(env, 'off'), { force: true });
  return routingMode(env);
}

export function routingBlock(env: Env): string | null {
  const mode = routingMode(env);
  if (mode === 'off') return 'PHANTOM is off. Run phantom on before retrying.';
  return mode === 'paused' ? 'PHANTOM is paused. Run phantom resume before retrying.' : null;
}
