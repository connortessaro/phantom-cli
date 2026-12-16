// docs: What the settings workspace shows, read in one call (`readWorkspace`) from local.json, the request log, the ChatGPT sign-in and the PATH, and read again after each command: the accounts (and whether a saved key goes to the macOS Keychain), the six figures on Home and its chart's hours, the agents phantom starts and any coding agent found on PATH, `phantom report` for 1, 7 and 30 days, the Routing rows as the flag values `phantom settings` takes (Standard, Frontier and Sensitivity open a dropdown; Improve AI model is a checkbox, `CHECKBOX_ROW`), whether a Phantom key is there for that checkbox, and the text its confirm shows. `loadModelOptions` reads each connected account's models for the Routing tab's and the setup wizard's dropdowns, which may call the network: Phantom AI's three routers (phantom, phantom:free and phantom:zdr) first, then the rest, each Phantom AI model tagged ZDR or free where Phantom AI says so. `targetLabel` names a Phantom AI router by those short names, and `typedTarget` checks what was typed as account:model. Never holds a key
import type { Env } from '../core/state.mts';
import { keychainOn } from '../core/secrets.mts';
import { AGENTS, ROUTES_HERE, onPath } from '../agents/command.mts';
import { agentsLookedUp } from '../agents/found.mts';
import { PHANTOM_AI, modelProblem, phantomModelAfterAccount, phantomRouterIds, phantomRouterName, splitTarget } from '../local/accounts.mts';
import { NOTHING_SAVED, SENSITIVITIES, TIER_NAME, type LocalSettings, type Target, type Tier } from '../local/config.mts';
import { listModels, type ModelEntry } from '../local/models.mts';
import { readRequests, reportText, summarize, type Report } from '../local/report.mts';
import type { RequestRecord } from '../local/request-log.mts';
import { resolveApiKey } from '../agents/phantom-key.mts';
import { improveAiModelText } from '../local/improve-ai-model.mts';
import { tracesFolder } from '../local/traces.mts';
import { shown } from '../local/keys.mts';
import { hourlyRequests, type HourColumn } from './chart.mts';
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

export type WorkspaceData = {
  saved: Record<TierRow, string>;
  configured: boolean;
  problem: string | null;
  keychain: boolean;
  providers: Provider[];
  figures: Figure[];
  hours: HourColumn[];
  agents: AgentRow[];
  usage: Record<UsageDays, Report>;
  phantomKeyFound: boolean;
  improveAiModelNotice: string;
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

export function targetLabel(value: string, providers: Provider[]): string {
  const colon = value.indexOf(':');
  const account = value.slice(0, colon);
  const provider = providers.find((p) => p.name === account);
  const model = value.slice(colon + 1);
  return `${provider?.kind === PHANTOM_AI.provider ? phantomRouterName(model) : model} · ${provider ? providerName(provider, providers) : shown(account)}`;
}

export function typedTarget(text: string, providers: Provider[]): string | null {
  const split = splitTarget(text);
  const provider = split && providers.find((p) => p.state.ready && p.name === split.name);
  if (!split || !provider) return null;
  const model = provider.kind === PHANTOM_AI.provider ? phantomModelAfterAccount(split.model) : split.model;
  return model && !modelProblem(provider.kind, model) ? `${provider.name}:${model}` : null;
}

const compact = (n: number) => (n < 1000 ? String(n) : n < 1_000_000 ? `${(n / 1000).toFixed(1)}K` : `${(n / 1_000_000).toFixed(1)}M`);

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
    { label: 'Tokens', value: compact(tokens), detail: 'in and out, last 24 hours' },
    { label: 'On Frontier', value: today.length ? `${Math.round((100 * frontier) / today.length)}%` : '–', detail: 'of requests, last 24 hours' },
    { label: 'Latency', value: middle === null ? '–' : `${(middle / 1000).toFixed(1)} s`, detail: 'median, last 24 hours' },
  ];
}

export function wrapLines(text: string, width: number): string[] {
  return text.split('\n').flatMap((line) => wrapLine(line, width));
}

function wrapLine(line: string, width: number): string[] {
  if (line.length <= width) return [line];
  const indent = /^ */.exec(line)![0];
  const lines: string[] = [];
  let current = indent;
  const isEmpty = () => current.trim() === '';
  for (let word of line.slice(indent.length).split(' ')) {
    if (!isEmpty() && current.length + 1 + word.length > width) {
      lines.push(current);
      current = indent + '  ';
    }
    while (current.length + word.length > width) {
      const room = Math.max(1, width - current.length);
      lines.push(current + word.slice(0, room));
      word = word.slice(room);
      current = indent + '  ';
    }
    current = isEmpty() ? current + word : `${current} ${word}`;
  }
  lines.push(current);
  return lines;
}

export const reportLines = (report: Report, width: number) => wrapLines(reportText(report), width);

export function readWorkspace(env: Env, installed: (bin: string) => boolean = onPath, now = Date.now()): WorkspaceData {
  const settings = readSettings(env, now);
  const config = settings.saved ?? NOTHING_SAVED;
  const records = settings.problem || !config.log ? [] : readRequests(env);
  const report = (days: UsageDays) => summarize(records, new Date(now - Number(days) * DAY));
  return {
    saved: savedRows(config),
    configured: settings.config !== null,
    problem: settings.problem,
    keychain: keychainOn(env),
    providers: settings.providers,
    figures: homeFigures(config, settings.providers, records, now),
    hours: hourlyRequests(records, now),
    agents: [
      ...ROUTES_HERE.map((agent) => ({ agent, name: AGENTS[agent].name, installed: installed(AGENTS[agent].bin), routesHere: settings.config !== null, starts: true })),
      ...agentsLookedUp(installed).found.map((agent) => ({ agent: agent.id, name: agent.name, installed: true, routesHere: false, starts: false })),
    ],
    usage: { '1': report('1'), '7': report('7'), '30': report('30') },
    phantomKeyFound: phantomKeyFound(env),
    improveAiModelNotice: improveAiModelText(true, tracesFolder(env)),
  };
}

const ROUTER_HINTS: Record<string, string> = {
  phantom: 'picks a model for each task',
  'phantom:free': 'free models only',
  'phantom:zdr': 'ZDR models only: no prompts or answers kept',
};

function phantomOption(account: string, providerLabel: string, model: ModelEntry): Option {
  const router = phantomRouterName(model.id);
  const tags = [...(model.zdr ? ['ZDR'] : []), ...(model.free ? ['free'] : [])];
  return {
    value: `${account}:${model.id}`,
    label: router,
    hint: [providerLabel, ...(Object.hasOwn(ROUTER_HINTS, router) ? [ROUTER_HINTS[router]] : tags)].join(' · '),
    phantomAi: { zdr: model.zdr === true, free: model.free === true },
  };
}

export async function loadModelOptions(env: Env, providers: Provider[]): Promise<ModelOptions> {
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
      options.push(...listed.map((m) => ({ value: `${list.account}:${m.id}`, label: m.id, hint: name })));
      return;
    }
    routers.push(...phantomRouterIds.flatMap((id) => listed.filter((m) => m.id === id).map((m) => phantomOption(list.account, name, m))));
    options.push(...listed.filter((m) => !phantomRouterIds.includes(m.id)).map((m) => phantomOption(list.account, name, m)));
  });
  return { status: 'ready', options: [...routers, ...options], problems };
}
