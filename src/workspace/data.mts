import type { Env } from '../core/state.mts';
import { keychainOn } from '../core/secrets.mts';
import { AGENTS, ROUTES_HERE, onPath } from '../agents/command.mts';
import { agentsLookedUp } from '../agents/found.mts';
import { readLastAgentRun } from '../agents/last-run.mts';
import { findModel, loadCatalog, type Catalog } from '../catalog/catalog.mts';
import { GATEWAY_HOST, PHANTOM_AI, providerHost, howToConnect, modelProblem, phantomModelAfterAccount, phantomRouterIds, phantomRouterName, splitTarget, CHATGPT_PLAN, BUILT_IN_NAMES } from '../local/accounts.mts';
import { NOTHING_SAVED, SENSITIVITIES, TIER_NAME, type LocalSettings, type Target, type Tier } from '../local/config.mts';
import { listModels, type ModelEntry } from '../local/models.mts';
import { readRequests, summarize, type Report } from '../local/report.mts';
import type { RequestRecord } from '../local/request-log.mts';
import { resolveApiKey } from '../agents/phantom-key.mts';
import { doNotTrack, improveAiModelAsk } from '../local/improve-ai-model.mts';
import { tracesFolder } from '../local/traces.mts';
import { shown } from '../local/keys.mts';
import { dailyRequests, hourlyRequests, type HourColumn } from './chart.mts';
import { compactCount, reportTableLines } from './report-table.mts';
import { providerName, readSettings, type Provider } from '../cli/accounts.mts';

export type Figure = { label: string; value: string; detail: string };

export type AgentRow = { agent: string; name: string; installed: boolean; routesHere: boolean; starts: boolean };

export type UsageDays = '1' | '7' | '30';
export const USAGE_DAYS: readonly UsageDays[] = ['1', '7', '30'];

export const TIER_ROWS = ['standard', 'frontier', 'sensitivity', 'improve-ai-model'] as const;
export type TierRow = (typeof TIER_ROWS)[number];
export const CHECKBOX_ROW = 'improve-ai-model';
export type DropdownRow = Exclude<TierRow, typeof CHECKBOX_ROW>;

export const TIER_ROW_NAMES: Record<TierRow, string> = {
  standard: 'Standard',
  frontier: 'Frontier',
  sensitivity: 'Sensitivity',
  'improve-ai-model': 'Improve AI model',
};

export type Option = { value: string; label: string; hint?: string; phantomAi?: { zdr: boolean; free: boolean } };

export type ModelOptions = { status: 'idle' } | { status: 'loading' } | { status: 'ready'; options: Option[]; problems: string[] };

export type ConnectableProvider = {
  name: string;
  provider: string;
  label: string;
  auth: 'oauth' | 'key';
  host: string | null;
};

export type WorkspaceData = {
  saved: Record<TierRow, string>;
  localLog: boolean;
  configured: boolean;
  problem: string | null;
  keychain: boolean;
  providers: Provider[];
  connectable: ConnectableProvider[];
  figures: Figure[];
  hours: HourColumn[];
  charts: Record<UsageDays, HourColumn[]>;
  agents: AgentRow[];
  lastRun: { agent: string; ago: string } | null;
  usage: Record<UsageDays, Report>;
  phantomKeyFound: boolean;
  improveAiModelAsk: string[];
  doNotTrack: boolean;
};

const DAY = 86_400_000;

const flagValue = (target: Target) => `${target.account}:${target.model}`;

export function savedRows(config: LocalSettings): Record<TierRow, string> {
  return {
    standard: config.tiers ? flagValue(config.tiers.standard) : '',
    frontier: config.tiers ? flagValue(config.tiers.frontier) : '',
    sensitivity: config.sensitivity,
    'improve-ai-model': config.improveAiModel ? 'on' : 'off',
  };
}

export const sensitivityOptions = (): Option[] => SENSITIVITIES.map((s) => ({ value: s, label: s }));

function phantomKeyFound(env: Env): boolean {
  try {
    return resolveApiKey(env) !== null;
  } catch {
    return false;
  }
}

export const GATEWAY_LABEL = 'Phantom AI';

export const providerOfTarget = (value: string, providers: Provider[]) => providers.find((p) => p.name === value.slice(0, value.indexOf(':')));

export function targetLabel(value: string, providers: Provider[]): string {
  const colon = value.indexOf(':');
  const account = value.slice(0, colon);
  const provider = providerOfTarget(value, providers);
  const model = value.slice(colon + 1);
  if (provider?.kind === PHANTOM_AI.provider && model.includes('/')) return model + ' · ' + GATEWAY_LABEL;
  return `${provider?.kind === PHANTOM_AI.provider ? phantomRouterName(model) : model} · ${provider ? providerName(provider, providers) : shown(account)}`;
}

export function typedTarget(text: string, providers: Provider[]): string | null {
  const split = splitTarget(text);
  const provider = split && providers.find((p) => p.state.ready && p.name === split.name);
  if (!split || !provider) return null;
  const model = provider.kind === PHANTOM_AI.provider ? phantomModelAfterAccount(split.model) : split.model;
  return model && !modelProblem(provider.kind, model) ? `${provider.name}:${model}` : null;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length / 2) - 1];
}

export function homeFigures(config: LocalSettings, providers: Provider[], records: RequestRecord[], now: number): Figure[] {
  const today = records.filter((r) => now - Date.parse(r.at) < DAY);
  const tierFigure = (tier: Tier): Figure => {
    if (!config.tiers) return { label: TIER_NAME[tier], value: '–', detail: 'not chosen' };
    const [model, provider] = targetLabel(flagValue(config.tiers[tier]), providers).split(' · ');
    return { label: TIER_NAME[tier], value: model, detail: provider };
  };
  const tokens = today.reduce((sum, r) => sum + (r.tokens ? r.tokens.in + r.tokens.out : 0), 0);
  const frontier = today.filter((r) => r.picked === 'frontier').length;
  const middle = median(today.map((r) => r.ms.total));
  return [
    tierFigure('standard'),
    tierFigure('frontier'),
    { label: 'Requests', value: String(today.length), detail: 'last 24 hours' },
    { label: 'Tokens', value: compactCount(tokens), detail: 'in and out, last 24 hours' },
    { label: 'On Frontier', value: today.length ? `${Math.round((100 * frontier) / today.length)}%` : '–', detail: 'of requests, last 24 hours' },
    { label: 'Latency', value: middle === null ? '–' : `${(middle / 1000).toFixed(1)} s`, detail: 'median, last 24 hours' },
  ];
}

export const reportLines = (report: Report, width: number) => reportTableLines(report, width);

const FEATURED_ACCOUNTS = ['phantom', 'chatgpt', 'openai', 'anthropic', 'gateway', 'zai', 'deepseek', 'openrouter', 'google', 'xai', 'groq', 'mistral'];

const ACCOUNT_FOR_PROVIDER: Record<string, string> = Object.fromEntries(
  Object.entries(BUILT_IN_NAMES).map(([account, provider]) => [provider, account]),
);

function connectableProviders(env: Env, existing: Provider[]): ConnectableProvider[] {
  const catalog = loadCatalog(env);
  const existingByKind = new Map<string, Provider>();
  for (const p of existing) {
    if (!existingByKind.has(p.kind)) existingByKind.set(p.kind, p);
  }
  const oauth: ConnectableProvider[] = [
    {
      name: existingByKind.get(PHANTOM_AI.provider)?.name ?? 'phantom',
      provider: PHANTOM_AI.provider,
      label: PHANTOM_AI.label,
      auth: 'oauth',
      host: null,
    },
    {
      name: existingByKind.get(CHATGPT_PLAN.provider)?.name ?? 'chatgpt',
      provider: CHATGPT_PLAN.provider,
      label: CHATGPT_PLAN.label,
      auth: 'oauth',
      host: null,
    },
  ];
  const keys: ConnectableProvider[] = Object.entries(catalog).flatMap(([id, entry]) => {
    if (howToConnect(catalog, id).by !== 'key') return [];
    const name = existingByKind.get(id)?.name ?? ACCOUNT_FOR_PROVIDER[id] ?? id;
    return [{ name, provider: id, label: entry.name, auth: 'key' as const, host: providerHost(catalog, id) }];
  });
  const rank = (name: string) => {
    const i = FEATURED_ACCOUNTS.indexOf(name);
    return i === -1 ? FEATURED_ACCOUNTS.length : i;
  };
  return [...oauth, ...keys].sort((a, b) => rank(a.name) - rank(b.name) || a.label.localeCompare(b.label));
}

function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export function readWorkspace(env: Env, installed: (bin: string) => boolean = onPath, now = Date.now()): WorkspaceData {
  const settings = readSettings(env, now);
  const config = settings.saved ?? NOTHING_SAVED;
  const records = settings.problem || !config.log ? [] : readRequests(env);
  const report = (days: UsageDays) => summarize(records, new Date(now - Number(days) * DAY));
  const last = readLastAgentRun(env);
  const lastRun = last && now >= last.startedAt.getTime() ? { agent: last.agent, ago: formatAge(now - last.startedAt.getTime()) } : null;
  return {
    saved: savedRows(config),
    localLog: config.log,
    configured: settings.config !== null,
    problem: settings.problem,
    keychain: keychainOn(env),
    providers: settings.providers,
    connectable: connectableProviders(env, settings.providers),
    figures: homeFigures(config, settings.providers, records, now),
    hours: hourlyRequests(records, now),
    charts: {
      '1': hourlyRequests(records, now),
      '7': dailyRequests(records, 7, now),
      '30': dailyRequests(records, 30, now),
    },
    agents: [
      ...ROUTES_HERE.map((agent) => ({ agent, name: AGENTS[agent].name, installed: installed(AGENTS[agent].bin), routesHere: settings.config !== null, starts: true })),
      ...agentsLookedUp(installed).found.map((agent) => ({ agent: agent.id, name: agent.name, installed: true, routesHere: false, starts: false })),
    ],
    lastRun,
    usage: { '1': report('1'), '7': report('7'), '30': report('30') },
    phantomKeyFound: phantomKeyFound(env),
    improveAiModelAsk: improveAiModelAsk(tracesFolder(env)),
    doNotTrack: doNotTrack(env),
  };
}

const ROUTER_HINTS: Record<string, string> = {
  phantom: 'picks a model for each task',
  'phantom:free': 'free models only',
  'phantom:zdr': 'ZDR models only: no prompts or answers kept',
};

const modelPrice = new WeakMap<Option, number>();

export function modelInputPrice(option: Option): number | undefined {
  return modelPrice.get(option);
}

function priceForModel(catalog: Catalog, kind: string, modelId: string): number | undefined {
  const direct = findModel(catalog, kind, modelId)?.price?.inputPerMillion;
  if (direct !== undefined) return direct;
  const slash = modelId.indexOf('/');
  if (slash > 0) return findModel(catalog, modelId.slice(0, slash), modelId.slice(slash + 1))?.price?.inputPerMillion;
  return undefined;
}

const CHEAP_MODEL_NAME = /(?:^|[-/_])(mini|nano|flash|haiku|lite|fast|small|spark|air|free)(?:$|[-/_0-9.])/i;
const FRONTIER_MODEL_NAME = /(?:^|[-/_])(opus|pro|ultra|max|heavy|o[134])(?:$|[-/_0-9.])/i;

function tierSortScore(option: Option, tier: Tier): number {
  const price = modelPrice.get(option);
  const id = option.label;
  if (tier === 'standard') {
    if (option.phantomAi?.free) return -2;
    if (price !== undefined) return price <= 1 ? -1 + price / 10 : 1 + price / 100;
    if (CHEAP_MODEL_NAME.test(id)) return -0.5;
    if (FRONTIER_MODEL_NAME.test(id)) return 100;
    return 0.5;
  }
  if (price !== undefined) return price === 0 ? 500 : -price;
  if (FRONTIER_MODEL_NAME.test(id)) return -5;
  if (CHEAP_MODEL_NAME.test(id)) return 50;
  return 0;
}

export function sortOptionsForTier(options: Option[], row: string): Option[] {
  if (row !== 'standard' && row !== 'frontier') return options;
  const routers: Option[] = [];
  const rest: { option: Option; index: number }[] = [];
  options.forEach((option, index) => {
    if (option.phantomAi && (option.label === 'phantom' || option.label === 'phantom:free' || option.label === 'phantom:zdr')) routers.push(option);
    else rest.push({ option, index });
  });
  rest.sort((a, b) => tierSortScore(a.option, row) - tierSortScore(b.option, row) || a.index - b.index);
  return [...routers, ...rest.map((item) => item.option)];
}

function withPrice(option: Option, price: number | undefined): Option {
  if (price !== undefined) modelPrice.set(option, price);
  return option;
}

function phantomOption(account: string, providerLabel: string, model: ModelEntry, price?: number): Option {
  const router = phantomRouterName(model.id);
  const tags = [...(model.zdr ? ['ZDR'] : []), ...(model.free ? ['free'] : [])];
  return withPrice(
    {
      value: `${account}:${model.id}`,
      label: router,
      hint: [providerLabel, ...(Object.hasOwn(ROUTER_HINTS, router) ? [ROUTER_HINTS[router]] : tags)].join(' · '),
      phantomAi: { zdr: model.zdr === true, free: model.free === true },
    },
    model.free ? 0 : price,
  );
}

export async function loadModelOptions(env: Env, providers: Provider[]): Promise<ModelOptions> {
  const catalog = loadCatalog(env);
  const connected = providers.filter((p) => p.state.ready);
  const lists = await Promise.all(connected.map((p) => listModels(p.name, p.account, env)));
  const routers: Option[] = [];
  const options: Option[] = [];
  const problems: string[] = [];
  lists.forEach((list, k) => {
    const name = providerName(connected[k], providers);
    if ('error' in list) {
      problems.push(`Could not load ${name}'s models (${list.error}). Type ${shown(list.account)}:<model> in the filter instead.`);
      return;
    }
    const listed = list.models.filter((m) => !m.hidden);
    if (list.kind !== PHANTOM_AI.provider) {
      options.push(...listed.map((m) => withPrice({ value: `${list.account}:${m.id}`, label: m.id, hint: name }, priceForModel(catalog, list.kind, m.id))));
      return;
    }
    routers.push(...phantomRouterIds.flatMap((id) => listed.filter((m) => m.id === id).map((m) => phantomOption(list.account, name, m))));
    options.push(...listed.filter((m) => !phantomRouterIds.includes(m.id)).map((m) => phantomOption(list.account, name, m, priceForModel(catalog, PHANTOM_AI.provider, m.id))));
  });
  return { status: 'ready', options: [...routers, ...options], problems };
}
