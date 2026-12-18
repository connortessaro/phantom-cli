import { existsSync } from 'node:fs';
import type { Env } from '../core/state.mts';
import { readSession } from '../chatgpt/session.mts';
import { loadCatalog } from '../catalog/catalog.mts';
import { BUILT_IN_NAMES, CHATGPT_PLAN, howToConnect, providerHost, providerLabel, providerNamed } from '../local/accounts.mts';
import { NOTHING_SAVED, TIERS, TIER_NAME, hasTiers, isPlanAccount, localConfigPath, readLocalSettings, type Account, type KeySource, type LocalConfig, type LocalSettings, type Tier } from '../local/config.mts';
import { keyRow } from '../local/keys.mts';
import { shown } from '../local/redact.mts';
import { readRequests } from '../local/report.mts';
import { requestLogPaths } from '../local/request-log.mts';

export type AccountState =
  | { ready: true; kind: 'signed-in' | 'key-found' }
  | { ready: false; kind: 'not-signed-in' | 'plan-use-off' | 'no-key-found' | 'no-key-yet' };

export const ACCOUNT_STATE_WORD: Record<AccountState['kind'], string> = {
  'signed-in': 'signed in',
  'key-found': 'key found',
  'not-signed-in': 'not signed in',
  'plan-use-off': 'plan use off',
  'no-key-found': 'no key found',
  'no-key-yet': 'no key yet',
};

export type AccountView = {
  name: string;
  kind: string;
  label: string;
  state: AccountState;
  from: string | null;
  hasKey: boolean;
  source: KeySource | null;
  host: string | null;
  problem: string | null;
  tiers: string[];
  usedBy: Tier[];
  requests: number | null;
};

function fromText(source: KeySource): string {
  if (source.from === 'saved') return 'saved in phantom';
  if (source.from === 'env') return `env ${source.name}`;
  return `Keychain "${shown(source.service)}"`;
}

const usedBy = (config: LocalSettings, name: string): Tier[] => TIERS.filter((tier) => config.tiers?.[tier].account === name);

function tiersOf(config: LocalSettings, name: string): string[] {
  return usedBy(config, name).map((tier) => `${TIER_NAME[tier]} (${config.tiers?.[tier].model})`);
}

export function readAccounts(env: Env, config: LocalSettings | null, now = Date.now()): AccountView[] {
  const session = readSession(env);
  const log = requestLogPaths(env);
  const catalog = loadCatalog(env);
  const logged = config?.log && (existsSync(log.current) || existsSync(log.previous));
  const recent = logged ? readRequests(env).filter((r) => now - Date.parse(r.at) < 24 * 3600_000) : [];
  const settings = config ?? NOTHING_SAVED;
  return Object.entries(settings.accounts).map(([name, account]): AccountView => {
    const tiers = tiersOf(settings, name);
    const requests = logged ? recent.filter((r) => r.account === name).length : null;
    const head = { name, kind: account.provider, label: providerLabel(catalog, account.provider), tiers, usedBy: usedBy(settings, name), requests, source: null, host: null, problem: null };
    if (isPlanAccount(account)) {
      const state: AccountState =
        session.kind === 'signed-out' ? { ready: false, kind: 'not-signed-in' } : session.kind === 'plan-off' ? { ready: false, kind: 'plan-use-off' } : { ready: true, kind: 'signed-in' };
      return { ...head, state, from: session.kind === 'signed-out' ? null : session.account.email, hasKey: false };
    }
    const row = keyRow(env, name, account);
    const state: AccountState = row.found ? { ready: true, kind: 'key-found' } : { ready: false, kind: account.signIn ? 'no-key-found' : 'no-key-yet' };
    return { ...head, state, from: account.signIn ? fromText(account.signIn) : null, hasKey: Boolean(account.signIn), source: account.signIn, host: account.host, problem: row.found ? null : (row.problem ?? null) };
  });
}

export const cut = (text: string, width: number) => (text.length <= width ? text : text.slice(0, Math.max(0, width - 1)) + '…');

export function accountStillNeeds(a: AccountView): string | null {
  switch (a.state.kind) {
    case 'signed-in':
    case 'key-found':
      return null;
    case 'not-signed-in':
      return 'needs sign-in';
    case 'plan-use-off':
      return 'needs plan use allowed';
    case 'no-key-found':
    case 'no-key-yet':
      return 'needs a key';
    default: {
      const unhandled: never = a.state;
      return unhandled;
    }
  }
}

const ALWAYS_LISTED = ['chatgpt', 'zai', 'gateway'];

export const OFFERED_KEY_ACCOUNTS = ['zai', 'zai-api', 'gateway', 'openrouter', 'anthropic', 'openai', 'deepseek'];

const readsVariable = (accounts: Record<string, Account>, name: string) => Object.values(accounts).some((a) => !isPlanAccount(a) && a.signIn?.from === 'env' && a.signIn.name === name);

function shellSource(env: Env, provider: string, accounts: Record<string, Account>): KeySource | null {
  const how = howToConnect(loadCatalog(env), provider);
  if (how.by !== 'key' || !how.defaultEnv || !env[how.defaultEnv]?.trim() || readsVariable(accounts, how.defaultEnv)) return null;
  return { from: 'env', name: how.defaultEnv };
}

function foundInShell(env: Env, accounts: Record<string, Account>): Record<string, Account> {
  const catalog = loadCatalog(env);
  const found: Record<string, Account> = {};
  for (const name of OFFERED_KEY_ACCOUNTS) {
    const provider = providerNamed(catalog, name);
    if (!provider || Object.hasOwn(accounts, name) || Object.values(accounts).some((a) => a.provider === provider)) continue;
    const signIn = shellSource(env, provider, { ...accounts, ...found });
    if (signIn) found[name] = { provider, signIn, host: providerHost(catalog, provider) };
  }
  return found;
}
const PROVIDER_ORDER = ALWAYS_LISTED.map((name) => BUILT_IN_NAMES[name]);
const rank = (provider: string) => (PROVIDER_ORDER.includes(provider) ? PROVIDER_ORDER.indexOf(provider) : PROVIDER_ORDER.length);

export type Provider = AccountView & { account: Account; inFile: boolean };

export type Settings = {
  config: LocalConfig | null;
  saved: LocalSettings | null;
  problem: string | null;
  accounts: AccountView[];
  providers: Provider[];
};

function readProviders(env: Env, config: LocalSettings, now: number): Provider[] {
  const accounts: Record<string, Account> = { ...config.accounts };
  for (const name of ALWAYS_LISTED) {
    const provider = BUILT_IN_NAMES[name];
    if (Object.values(config.accounts).some((a) => a.provider === provider)) continue;
    if (Object.hasOwn(accounts, name)) continue;
    accounts[name] = provider === CHATGPT_PLAN.provider ? { provider, signIn: { plan: 'chatgpt' } } : { provider, signIn: shellSource(env, provider, accounts), host: providerHost(loadCatalog(env), provider) };
  }
  Object.assign(accounts, foundInShell(env, accounts));
  return readAccounts(env, { ...config, accounts }, now)
    .map((view) => ({ ...view, account: accounts[view.name], inFile: Object.hasOwn(config.accounts, view.name) }))
    .sort((a, b) => rank(a.kind) - rank(b.kind));
}

export function readSettings(env: Env, now = Date.now()): Settings {
  let saved: LocalSettings | null = null;
  if (existsSync(localConfigPath(env))) {
    try {
      saved = readLocalSettings(env);
    } catch (err) {
      return { config: null, saved: null, problem: (err as Error).message, accounts: [], providers: [] };
    }
  }
  const config = saved && hasTiers(saved) ? saved : null;
  return { config, saved, problem: null, accounts: readAccounts(env, saved, now), providers: readProviders(env, saved ?? NOTHING_SAVED, now) };
}

export const providerName = (p: Provider, all: Provider[]) => (all.filter((q) => q.kind === p.kind).length > 1 ? `${p.label} (${shown(p.name)})` : p.label);
