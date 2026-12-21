import path from 'node:path';
import { projectRouting, projectRoot } from '../bridge/project.mts';
import { recommendedConfig } from '../bridge/recommend.mts';
import { folderConnections } from '../bridge/connection.mts';
import { label, localActivity, type Activity } from '../bridge/live.mts';
import type { Env } from '../core/state.mts';
import { keychainOn } from '../core/secrets.mts';
import { AGENTS, ROUTES_HERE, onPath, type Agent } from '../agents/command.mts';
import { agentsLookedUp } from '../agents/found.mts';
import { readLastAgentRun } from '../agents/last-run.mts';
import { findModel, loadCatalog, type Catalog } from '../catalog/catalog.mts';
import { providerHost, howToConnect, modelProblem, CHATGPT_PLAN, BUILT_IN_NAMES } from '../local/accounts.mts';
import { NOTHING_SAVED, TIER_NAME, formatTarget, parseTarget, type LocalSettings, type Sensitivity, type Tier } from '../local/config.mts';
import { listModels } from '../local/models.mts';
import { readRequests, summarize, type Report } from '../local/report.mts';
import type { RequestRecord } from '../local/request-log.mts';
import { doNotTrack, improveAiModelAsk } from '../local/improve-ai-model.mts';
import { tracesFolder } from '../local/traces.mts';
import { shown } from '../local/redact.mts';
import { dailyRequests, hourlyRequests, type HourColumn } from './chart.mts';
import { compactCount, reportTableLines } from './report-table.mts';
import { providerName, readSettings, type Provider } from '../cli/accounts.mts';

export type Figure = { label: string; value: string; detail: string };
export type HomeFigures = { tiers: Record<Tier, Figure>; stats: Figure[] };

/** A coding agent on the Agent tab: one PHANTOM starts and routes, or one it only found on PATH. */
export type AgentRow =
  | { starts: true; agent: Agent; name: string; installed: boolean; routesHere: boolean }
  | { starts: false; agent: string; name: string; installed: true; routesHere: false };
export type StartableAgentRow = Extract<AgentRow, { starts: true }>;

export type UsageDays = '1' | '7' | '30';
export const USAGE_DAYS: readonly UsageDays[] = ['1', '7', '30'];

export const TIER_ROWS = ['standard', 'frontier', 'sensitivity', 'improve-ai-model'] as const;
export type TierRow = (typeof TIER_ROWS)[number];
export const CHECKBOX_ROW = 'improve-ai-model';

export const FRONTIER_USE: Record<Sensitivity, string> = { balanced: 'Balanced', conservative: 'More', strict: 'Most' };

export const TIER_ROW_NAMES: Record<TierRow, string> = {
  standard: 'Standard',
  frontier: 'Frontier',
  sensitivity: 'Frontier use',
  'improve-ai-model': 'Improve AI model',
};

export type Option = { value: string; label: string; hint?: string };

export type ModelOptions = { status: 'idle' } | { status: 'loading' } | { status: 'ready'; options: Option[]; problems: string[] };

export type ConnectableProvider = {
  name: string;
  provider: string;
  label: string;
  auth: 'oauth' | 'key';
  host: string | null;
};

export type WorkspaceActivity = Activity & ReturnType<typeof folderConnections> & { approvalsUnavailable: boolean };

export function readWorkspaceActivity(env: Env): WorkspaceActivity {
  const activity = localActivity(env);
  try {
    return { ...activity, ...folderConnections(env), approvalsUnavailable: false };
  } catch {
    return { ...activity, enabledHere: [], approvedHere: [], needsReview: [], projectName: label(path.basename(process.cwd())), projectKey: '', approvalsUnavailable: true };
  }
}

export type WorkspaceData = {
  live: WorkspaceActivity;
  saved: Record<TierRow, string>;
  localLog: boolean;
  configured: boolean;
  recommended: boolean;
  routing: Record<TierRow, string>;
  projectProblem: string | null;
  projectOverrides: boolean;
  modelPins: Partial<Record<Tier, string>>;
  retiredProvider: boolean;
  problem: string | null;
  keychain: boolean;
  providers: Provider[];
  connectable: ConnectableProvider[];
  figures: HomeFigures;
  charts: Record<UsageDays, HourColumn[]>;
  agents: AgentRow[];
  lastRun: { agent: string; ago: string } | null;
  usage: Record<UsageDays, Report>;
  improveAiModelAsk: string[];
  doNotTrack: boolean;
};

const DAY = 86_400_000;

export function savedRows(config: LocalSettings): Record<TierRow, string> {
  return {
    standard: config.tiers ? formatTarget(config.tiers.standard) : '',
    frontier: config.tiers ? formatTarget(config.tiers.frontier) : '',
    sensitivity: config.sensitivity,
    'improve-ai-model': config.improveAiModel ? 'on' : 'off',
  };
}

/** The provider a tier's value (`account:model`, or '' when none is chosen) routes to. */
export const providerOfTarget = (value: string, providers: Provider[]) => {
  const account = parseTarget(value)?.account;
  return providers.find((p) => p.name === account);
};

function accountLabel(account: string, providers: Provider[]): string {
  const provider = providers.find((p) => p.name === account);
  return provider ? providerName(provider, providers) : shown(account);
}

/** A tier's value in words, `glm-5.4 · Z.AI Coding Plan`, or `not chosen` for ''. */
export function targetLabel(value: string, providers: Provider[]): string {
  const target = parseTarget(value);
  return target ? `${target.model} · ${accountLabel(target.account, providers)}` : 'not chosen';
}

export function typedTarget(text: string, providers: Provider[]): string | null {
  const target = parseTarget(text);
  const ready = target && providers.some((p) => p.state.ready && p.name === target.account);
  if (!target || !ready) return null;
  return target.model && !modelProblem(target.model) ? formatTarget(target) : null;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length / 2) - 1];
}

export function homeFigures(config: LocalSettings, providers: Provider[], records: RequestRecord[], now: number): HomeFigures {
  const today = records.filter((r) => now - Date.parse(r.at) < DAY);
  const tierFigure = (tier: Tier): Figure => {
    if (!config.tiers) return { label: TIER_NAME[tier], value: '–', detail: 'not chosen' };
    const { account, model } = config.tiers[tier];
    return { label: TIER_NAME[tier], value: model, detail: accountLabel(account, providers) };
  };
  const measured = today.flatMap(r => r.tokens ? [r.tokens] : []);
  const tokens = measured.reduce((sum, t) => sum + t.in + t.out, 0);
  const frontier = today.filter((r) => r.picked === 'frontier').length;
  const middle = median(today.map((r) => r.ms.total));
  return {
    tiers: { standard: tierFigure('standard'), frontier: tierFigure('frontier') },
    stats: [
      { label: 'Requests', value: String(today.length), detail: 'last 24 hours' },
      { label: 'Tokens', value: measured.length ? compactCount(tokens) : '–', detail: measured.length < today.length ? `${measured.length}/${today.length} measured` : 'in and out, last 24 hours' },
      { label: 'On Frontier', value: today.length ? `${Math.round((100 * frontier) / today.length)}%` : '–', detail: 'of requests, last 24 hours' },
      { label: 'Latency', value: middle === null ? '–' : `${(middle / 1000).toFixed(1)} s`, detail: 'median, last 24 hours' },
    ],
  };
}

export const reportLines = (report: Report, width: number) => reportTableLines(report, width);

const FEATURED_ACCOUNTS = ['chatgpt', 'openai', 'anthropic', 'gateway', 'zai', 'deepseek', 'openrouter', 'google', 'xai', 'groq', 'mistral'];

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

export function usageFor(records: RequestRecord[], now: number) {
  const report = (days: UsageDays) => summarize(records, new Date(now - Number(days) * DAY));
  return {
    charts: {
      '1': hourlyRequests(records, now),
      '7': dailyRequests(records, 7, now),
      '30': dailyRequests(records, 30, now),
    },
    usage: { '1': report('1'), '7': report('7'), '30': report('30') },
  };
}

export function readWorkspace(env: Env, installed: (bin: string) => boolean = onPath, now = Date.now()): WorkspaceData {
  const settings = readSettings(env, now);
  const config = settings.saved ?? NOTHING_SAVED;
  const recommendation = recommendedConfig(env, settings);
  const base = settings.config ?? recommendation;
  let effective = base;
  let modelPins: WorkspaceData['modelPins'] = {};
  let projectProblem: string | null = null;
  try {
    if (base) ({ config: effective, pins: modelPins } = projectRouting(env, projectRoot(env), base));
  } catch (err) {
    projectProblem = (err as Error).message;
  }
  const routing = savedRows(effective ?? config);
  const defaults = savedRows(base ?? config);
  if (recommendation && (routing.standard !== defaults.standard || routing.frontier !== defaults.frontier)) {
    projectProblem = 'Choose default models in Settings before applying project overrides.';
  }
  const records = settings.problem || !config.log ? [] : readRequests(env);
  const last = readLastAgentRun(env);
  const lastRun = last && now >= last.startedAt.getTime() ? { agent: last.agent, ago: formatAge(now - last.startedAt.getTime()) } : null;
  return {
    live: readWorkspaceActivity(env),
    saved: savedRows(config),
    localLog: config.log,
    configured: settings.config !== null,
    recommended: Boolean(recommendation),
    routing,
    projectProblem,
    modelPins,
    projectOverrides: TIER_ROWS.some((row) => routing[row] !== defaults[row]),
    problem: settings.problem,
    keychain: keychainOn(env),
    providers: settings.providers.filter((provider) => provider.kind !== 'phantom'),
    retiredProvider: [routing.standard, routing.frontier].some((target) => providerOfTarget(target, settings.providers)?.kind === 'phantom'),
    connectable: connectableProviders(env, settings.providers),
    figures: homeFigures(effective ?? config, settings.providers, records, now),
    ...usageFor(records, now),
    agents: [
      ...ROUTES_HERE.map((agent): AgentRow => ({ agent, name: AGENTS[agent].name, installed: installed(AGENTS[agent].bin), routesHere: settings.config !== null, starts: true })),
      ...agentsLookedUp(installed).found.map((agent): AgentRow => ({ agent: agent.id, name: agent.name, installed: true, routesHere: false, starts: false })),
    ],
    lastRun,
    improveAiModelAsk: improveAiModelAsk(tracesFolder(env)),
    doNotTrack: doNotTrack(env),
  };
}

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
  const rest = options.map((option, index) => ({ option, index }));
  rest.sort((a, b) => tierSortScore(a.option, row) - tierSortScore(b.option, row) || a.index - b.index);
  return rest.map((item) => item.option);
}

function withPrice(option: Option, price: number | undefined): Option {
  if (price !== undefined) modelPrice.set(option, price);
  return option;
}

export async function loadModelOptions(env: Env, providers: Provider[]): Promise<ModelOptions> {
  const catalog = loadCatalog(env);
  const connected = providers.filter((p) => p.state.ready);
  const lists = await Promise.all(connected.map((p) => listModels(p.name, p.account, env)));
  const options: Option[] = [];
  const problems: string[] = [];
  lists.forEach((list, k) => {
    const name = providerName(connected[k], providers);
    if ('error' in list) {
      problems.push(`Could not load ${name}'s models (${list.error}). Type ${shown(list.account)}:<model> in the filter instead.`);
      return;
    }
    const listed = list.models.filter((m) => !m.hidden);
    options.push(...listed.map((m) => withPrice({ value: formatTarget({ account: list.account, model: m.id }), label: m.id, hint: name }, priceForModel(catalog, list.kind, m.id))));
  });
  return { status: 'ready', options, problems };
}
