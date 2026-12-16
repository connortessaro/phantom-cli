// docs: The settings file of phantom on this computer, local.json in the CLI's state folder: the accounts (a models.dev provider id, saved as `kind`, the one address a key account's key goes to, saved as `host`, and how it signs in: where its key comes from, saved as `key`: phantom's saved key, an environment variable or a macOS Keychain item, never the key; a ChatGPT plan account signs in with `phantom settings chatgpt login` instead, and a Phantom AI account with `phantom login`), the account and model for each tier (a Phantom AI router may be written phantom, phantom:free or phantom:zdr, and the ids a CLI before the rename wrote, phantom-1, phantom-1:free and phantom-1:private, are read too; any of them is read as phantom, phantom:free or phantom:private and saved as that id), whether to save the request log, the router's sensitivity, and whether Improve AI model is on (`improveAiModel`, off unless turned on: the traces and command names shared with Phantom AI, local/improve-ai-model.mts). Reads it into a checked shape (passing over top-level fields a newer phantom added, ignoring the retired `trial`, `traces` and `telemetry`, which never turn sharing on and are dropped on the next write, and reading the `kind` names CLI 1.8.0 wrote as provider ids), and writes it (what `phantom settings` set) with no keys and with no tiers until both are chosen, so a key saved first leaves routing unset (`readLocalSettings` reads it either way, `readLocalConfig` only once it has tiers, and `tiersSaved` says which), keeping those newer fields. A write stops when the file changed since this process last read it, so two phantom commands saving at once can't drop one's change
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { die } from '../core/errors.mts';
import { stateDir, writePrivate, type Env } from '../core/state.mts';
import { CHATGPT_PLAN, OLD_KINDS, PHANTOM_AI, isEnvName, isKeyHost, modelProblem, phantomRouterIdIn, phantomRouterName } from './accounts.mts';
import { shown } from './keys.mts';

export type Tier = 'standard' | 'frontier';
export const TIERS: readonly Tier[] = ['standard', 'frontier'];
export const TIER_NAME: Record<Tier, string> = { standard: 'Standard', frontier: 'Frontier' };

export type Sensitivity = 'balanced' | 'conservative' | 'strict';
export const SENSITIVITIES: readonly Sensitivity[] = ['balanced', 'conservative', 'strict'];

export type KeySource = { from: 'saved' } | { from: 'env'; name: string } | { from: 'keychain'; service: string; account?: string };

export type KeyAccount = { provider: string; signIn: KeySource | null; host: string | null };

export type PlanAccount = { provider: string; signIn: { plan: 'chatgpt' | 'phantom' } };

export type Account = KeyAccount | PlanAccount;

export const isPlanAccount = (account: Account): account is PlanAccount => account.signIn !== null && 'plan' in account.signIn;

export type Target = { account: string; model: string };

export type LocalConfig = {
  log: boolean;
  sensitivity: Sensitivity;
  improveAiModel: boolean;
  accounts: Record<string, Account>;
  tiers: Record<Tier, Target>;
};

export type LocalSettings = Omit<LocalConfig, 'tiers'> & { tiers: Record<Tier, Target> | null };

export const hasTiers = (settings: LocalSettings): settings is LocalConfig => settings.tiers !== null;

export function localConfigPath(env: Env): string {
  return path.join(stateDir(env), 'local.json');
}

export const NOTHING_SAVED: LocalSettings = { log: true, sensitivity: 'balanced', improveAiModel: false, accounts: {}, tiers: null };

const TOP_LEVEL_FIELDS = ['mode', 'trial', 'traces', 'telemetry', 'log', 'sensitivity', 'improveAiModel', 'accounts', 'tiers'];

const textAtLastRead = new Map<string, string | null>();

const textOnDisk = (file: string): string | null => (existsSync(file) ? readFileSync(file, 'utf8') : null);

export function writeLocalConfig(env: Env, config: LocalSettings): string {
  const file = localConfigPath(env);
  if (textAtLastRead.has(file) && textAtLastRead.get(file) !== textOnDisk(file)) {
    die(`${file} changed after phantom read it (another phantom command saved it), so phantom didn't write over that change. Run the command again.`, 'local_config_changed');
  }
  const { tiers: chosen, ...rest } = config;
  const saved = { ...rest, accounts: accountsOnDisk(config.accounts), ...(chosen && { tiers: chosen }), ...newerFields(file) };
  const { tiers } = parseLocalSettings(JSON.stringify(saved));
  const text = JSON.stringify({ ...saved, ...(tiers && { tiers }) }, null, 2) + '\n';
  writePrivate(env, file, text);
  textAtLastRead.set(file, text);
  return file;
}

function accountsOnDisk(accounts: Record<string, Account>): Record<string, { kind: string; key?: KeySource | null; host?: string }> {
  return Object.fromEntries(Object.entries(accounts).map(([name, account]) => [name, isPlanAccount(account) ? { kind: account.provider } : { kind: account.provider, key: account.signIn, ...(account.host && { host: account.host }) }]));
}

function newerFields(file: string): Record<string, unknown> {
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
  return Object.fromEntries(Object.entries(saved).filter(([field]) => !TOP_LEVEL_FIELDS.includes(field)));
}

export function readLocalSettings(env: Env): LocalSettings {
  const file = localConfigPath(env);
  const text = textOnDisk(file);
  textAtLastRead.set(file, text);
  if (text === null) return die(`No ${file} yet. Run phantom settings to choose your accounts and tiers.`, 'local_config_missing');
  return parseLocalSettings(text, file);
}

export function readLocalConfig(env: Env): LocalConfig {
  const settings = readLocalSettings(env);
  if (!hasTiers(settings)) return die(`${localConfigPath(env)} has no tiers yet. Run phantom settings to choose a model for Standard and Frontier.`, 'local_tiers_missing');
  return settings;
}

export function savedOrNothing(env: Env): LocalSettings {
  const file = localConfigPath(env);
  if (existsSync(file)) return readLocalSettings(env);
  textAtLastRead.set(file, null);
  return NOTHING_SAVED;
}

export function tiersSaved(env: Env): boolean {
  if (!existsSync(localConfigPath(env))) return false;
  try {
    return hasTiers(readLocalSettings(env));
  } catch {
    return true;
  }
}


const ENV_NAME_RULE = 'the name of an environment variable, such as ZAI_API_KEY, never the key itself';

const NAME_RULE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const isAccountName = (name: string) => NAME_RULE.test(name);

const isProviderId = (id: unknown): id is string => typeof id === 'string' && NAME_RULE.test(id);

export const MOVE_ASIDE = 'Move it aside, then run phantom settings.';

export function parseLocalConfig(text: string, file = 'local.json'): LocalConfig {
  const settings = parseLocalSettings(text, file);
  if (!hasTiers(settings)) bad('it has no tiers. Run phantom settings to choose a model for Standard and Frontier');
  return settings;
}

export function parseLocalSettings(text: string, file = 'local.json'): LocalSettings {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    die(`${file} is not valid JSON. ${MOVE_ASIDE}`, 'local_config_invalid');
  }
  const top = record(raw, 'the file');
  const log = top.log ?? true;
  if (typeof log !== 'boolean') bad('log must be true or false');
  const sensitivity = top.sensitivity ?? 'balanced';
  if (!SENSITIVITIES.includes(sensitivity as Sensitivity)) bad('sensitivity must be balanced, conservative or strict');
  const improveAiModel = top.improveAiModel ?? false;
  if (typeof improveAiModel !== 'boolean') bad('improveAiModel must be true or false');

  const accounts: Record<string, Account> = {};
  for (const [name, value] of Object.entries(record(top.accounts, 'accounts'))) {
    if (!isAccountName(name)) bad(`accounts: "${shown(name)}" can't be an account's name. A name is letters, digits, ., - and _, starting with a letter or digit`);
    const entry = record(value, `accounts.${name}`);
    onlyKeys(entry, ['kind', 'key', 'keyEnv', 'host'], `accounts.${name}`);
    if (!isProviderId(entry.kind)) bad(`accounts.${name}.kind must be a provider id from models.dev, such as deepseek`);
    const provider = Object.hasOwn(OLD_KINDS, entry.kind) ? OLD_KINDS[entry.kind] : entry.kind;
    if (provider === PHANTOM_AI.provider) {
      onlyKeys(entry, ['kind'], `accounts.${name}`);
      accounts[name] = { provider, signIn: { plan: 'phantom' } };
      continue;
    }
    if (provider === CHATGPT_PLAN.provider) {
      for (const field of ['key', 'keyEnv', 'host']) {
        if (entry[field] !== undefined) bad(`accounts.${name} takes no ${field}: a ChatGPT plan account uses the sign-in from phantom settings chatgpt login`);
      }
      accounts[name] = { provider, signIn: { plan: 'chatgpt' } };
      continue;
    }
    if (entry.keyEnv !== undefined && entry.key !== undefined) bad(`accounts.${name} has both keyEnv and key. Keep key`);
    if (entry.host !== undefined && (typeof entry.host !== 'string' || !isKeyHost(entry.host))) bad(`accounts.${name}.host must be the https address phantom sends this account's key to, such as https://api.deepseek.com`);
    const host = entry.host ?? null;
    if (entry.keyEnv !== undefined) {
      if (typeof entry.keyEnv !== 'string' || !isEnvName(entry.keyEnv)) bad(`accounts.${name}.keyEnv must be ${ENV_NAME_RULE}`);
      accounts[name] = { provider, signIn: { from: 'env', name: entry.keyEnv }, host };
      continue;
    }
    accounts[name] = { provider, signIn: entry.key == null ? null : keySource(entry.key, name), host };
  }

  const base = { log, sensitivity: sensitivity as Sensitivity, improveAiModel, accounts };
  if (top.tiers === undefined) return { ...base, tiers: null };
  const tiersRaw = record(top.tiers, 'tiers');
  onlyKeys(tiersRaw, TIERS, 'tiers');
  const tier = (name: Tier): Target => {
    const where = `tiers.${name}`;
    const entry = record(tiersRaw[name], where);
    if (entry.fallback !== undefined) bad(`${where}.fallback is no longer used, since phantom never moves a tier to another account. Delete it from the file`);
    onlyKeys(entry, ['account', 'model'], where);
    if (typeof entry.account !== 'string' || !Object.hasOwn(accounts, entry.account)) bad(`${where}.account must name one of the accounts`);
    if (typeof entry.model !== 'string') bad(`${where}.model must be a model id`);
    const provider = accounts[entry.account].provider;
    const model = provider === PHANTOM_AI.provider ? (phantomRouterIdIn(entry.model) ?? entry.model) : entry.model;
    const problem = modelProblem(provider, model);
    if (problem) bad(`${where}.model: ${problem}`);
    return { account: entry.account, model };
  };
  return { ...base, tiers: { standard: tier('standard'), frontier: tier('frontier') } };
}

export function describeTier(target: Target, accounts: LocalConfig['accounts']): string {
  const model = accounts[target.account]?.provider === PHANTOM_AI.provider ? phantomRouterName(target.model) : target.model;
  return `${model} on ${shown(target.account)}`;
}

export function accountsInUse(config: LocalConfig): string[] {
  return [...new Set(TIERS.map((tier) => config.tiers[tier].account))];
}

function keySource(value: unknown, account: string): KeySource {
  const where = `accounts.${account}.key`;
  const entry = record(value, where);
  switch (entry.from) {
    case 'saved':
      onlyKeys(entry, ['from'], where);
      return { from: 'saved' };
    case 'env':
      onlyKeys(entry, ['from', 'name'], where);
      if (typeof entry.name !== 'string' || !isEnvName(entry.name)) bad(`${where}.name must be ${ENV_NAME_RULE}`);
      return { from: 'env', name: entry.name };
    case 'keychain':
      onlyKeys(entry, ['from', 'service', 'account'], where);
      if (typeof entry.service !== 'string' || !entry.service) bad(`${where}.service must name a Keychain item's service`);
      if (entry.account !== undefined && (typeof entry.account !== 'string' || !entry.account)) bad(`${where}.account must be a Keychain account name`);
      return entry.account === undefined ? { from: 'keychain', service: entry.service } : { from: 'keychain', service: entry.service, account: entry.account };
    default:
      bad(`${where}.from must be saved, env or keychain`);
  }
}

function bad(why: string): never {
  die(`local.json: ${why}.`, 'local_config_invalid');
}

function record(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad(`${where} must be an object`);
  return value as Record<string, unknown>;
}

function onlyKeys(entry: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const extra = Object.keys(entry).find((k) => !allowed.includes(k));
  if (extra !== undefined) bad(`${where} has a field phantom doesn't know: "${extra.slice(0, 40)}"`);
}
