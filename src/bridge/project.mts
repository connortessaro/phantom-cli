import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';
import { die } from '../core/errors.mts';
import { stateDir, type Env } from '../core/state.mts';
import { folderKey } from './live.mts';
import { SENSITIVITIES, TIERS, parseTarget, type LocalConfig, type Sensitivity, type Tier } from '../local/config.mts';
import { modelProblem } from '../local/accounts.mts';

const preferences = (directory: string) => path.join(directory, '.agents', 'phantom.toml');

export const projectApprovals = (env: Env, project: string) => path.join(stateDir(env), 'connections', 'project-' + folderKey(project));

export function projectRoot(env: Env, cwd = realpathSync(process.cwd())) {
  const home = env.HOME && existsSync(env.HOME) ? realpathSync(env.HOME) : undefined;
  for (let dir = cwd; dir !== home && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git')) || existsSync(preferences(dir)) || existsSync(projectApprovals(env, dir))) return dir;
  }
  return cwd;
}

function readPreferences(file: string) {
  if (!existsSync(file)) return {};
  try {
    const info = lstatSync(file);
    if (info.isFile() && info.size <= 8192) {
      const fields = parse(readFileSync(file, 'utf8'));
      if (Object.entries(fields).every(([key, value]) => ['standard', 'frontier', 'sensitivity'].includes(key) && typeof value === 'string')) return fields;
    }
  } catch {
    return die('Cannot read .agents/phantom.toml. Check the TOML syntax.', 'project_config');
  }
  return die('Use only standard, frontier and sensitivity strings in .agents/phantom.toml.', 'project_config');
}

export function projectConfig(env: Env, project: string, config: LocalConfig): LocalConfig {
  return projectRouting(env, project, config).config;
}

export function projectRouting(env: Env, project: string, config: LocalConfig) {
  const global = env.HOME ? readPreferences(preferences(env.HOME)) : {};
  const local = project === env.HOME ? {} : readPreferences(preferences(project));
  const fields: Record<string, unknown> = { ...global, ...local };
  const sensitivity = (fields.sensitivity ?? config.sensitivity) as Sensitivity;
  if (!SENSITIVITIES.includes(sensitivity)) die('Choose balanced, conservative or strict in .agents/phantom.toml.', 'project_config');
  const tiers = { ...config.tiers };
  const pins: Partial<Record<Tier, string>> = {};
  for (const tier of TIERS) {
    if (fields[tier] === undefined) continue;
    const target = parseTarget(fields[tier] as string);
    if (!target?.model || !Object.hasOwn(config.accounts, target.account) || modelProblem(target.model) || /[\p{Cc}\p{Cf}\s]/u.test(target.model) || target.model.length > 100) {
      return die('Use a saved account and model for ' + tier + ' in .agents/phantom.toml.', 'project_config');
    }
    pins[tier] = Object.hasOwn(local, tier) ? '.agents/phantom.toml' : '~/.agents/phantom.toml';
    tiers[tier] = target;
  }
  return { config: { ...config, sensitivity, tiers }, pins };
}
