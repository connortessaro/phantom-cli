// docs: What the screen of `phantom` alone shows under the ghost header, as data (`homeScreen`) and as lines (`homeLines`): the ROUTING block (each tier's "model · account" and what it is for, or the problem an account has under the tier it breaks, with the key that fixes the first one, a missing Phantom key on its own line, then the last 24 hours from requests.jsonl, counted by `phantom report`'s own code), a selectable "Set up routing" row (the setup wizard) when local.json is missing or has no tiers or "Open settings" when it does not read, the AGENTS rows (the last one started first with when, dimmed and not offered while no agent can start: no local.json, one that does not read, or an account a tier uses with no key), the other coding agents found on PATH folded into one line, and the key line. A problem is only what phantom can know: an account a tier uses with no key or no sign-in, no Phantom key (every step goes to Frontier), or an account whose last logged request was refused its key (401 or 403) after local.json was last saved. The header says where the Phantom key comes from: phantom login, PHANTOM_API_KEY or PHANTOM_KEY_NAME
import type { Agent } from '../agents/command.mts';
import { isRoutedAgent, type LookedUpAgent } from '../agents/found.mts';
import type { LastAgentRun } from '../agents/last-run.mts';
import type { PhantomKey } from '../agents/phantom-key.mts';
import { cut, type AccountView, type Settings } from './accounts.mts';
import { cutMiddle, fitLine, type Paint } from '../core/style.mts';
import { VERSION } from '../core/version.mts';
import type { Catalog } from '../catalog/catalog.mts';
import { CHATGPT_PLAN, PHANTOM_AI, accountLabel } from '../local/accounts.mts';
import { TIERS, TIER_NAME, type Tier } from '../local/config.mts';
import { shown } from '../local/keys.mts';
import { parseSince, summarize } from '../local/report.mts';
import type { RequestRecord } from '../local/request-log.mts';

export type HomeAction = { kind: 'start'; agent: Agent } | { kind: 'settings' } | { kind: 'set-up' } | { kind: 'report' } | { kind: 'help' } | { kind: 'fix'; argv: string[] };

type ProblemKind = 'no-key' | 'refused-key' | 'chatgpt-sign-in' | 'phantom-sign-in' | 'no-phantom-key';

export type PhantomKeyFrom = PhantomKey['from'];

export type RoutingProblem = { kind: ProblemKind; account: string; label: string; tiers: Tier[]; what: string };

export type RoutingStatus = { kind: 'ready' } | { kind: 'problems'; problems: RoutingProblem[] } | { kind: 'not-set-up' } | { kind: 'unreadable'; problem: string };

export type TierRow = { tier: Tier; model: string; account: string; problem: RoutingProblem | null };

export type LastDayNumbers = { requests: number; movedUp: number };

export type HomeRow = { key: string; label: string; hint: string; action: HomeAction };

export type HomeKey = { key: string; words: string; action: HomeAction | null; shown: boolean };

export type HomeScreen = {
  version: string;
  phantomKeyFrom: PhantomKeyFrom | null;
  routing: { status: RoutingStatus; tiers: TierRow[]; lastDay: LastDayNumbers | null };
  rows: HomeRow[];
  agents: { rows: HomeRow[]; selectable: boolean; aside: string; alsoFound: string[] };
  keys: HomeKey[];
};

export type HomeInputs = {
  settings: Settings;
  catalog: Catalog;
  routingSavedAt: Date | null;
  agents: { start: LookedUpAgent[]; found: LookedUpAgent[] };
  lastRun: LastAgentRun | null;
  records: RequestRecord[];
  phantomKeyFrom: PhantomKeyFrom | null;
  now: Date;
};

const TIER_PURPOSE: Record<Tier, string> = { standard: 'most steps', frontier: 'hard steps and retries' };

const NO_AGENT = 'No coding agent phantom can start was found. Install pi, OpenCode, Claude Code or Codex, then run phantom again.';

const SET_UP: HomeRow = { key: 's', label: 'Set up routing', hint: '', action: { kind: 'set-up' } };

const OPEN_SETTINGS: HomeRow = { key: 's', label: 'Open settings', hint: '', action: { kind: 'settings' } };

type Fix = { argv: (account: string) => string[]; words: (label: string) => string; consequence: (tiers: string) => string; press: string };

const FIXES: Record<ProblemKind, Fix> = {
  'no-key': { argv: (account) => ['settings', 'key', 'set', account], words: (label) => `add ${label} key`, consequence: () => "Agents can't start until it has a key.", press: 'to paste one' },
  'refused-key': { argv: (account) => ['settings', 'key', 'set', account], words: (label) => `new ${label} key`, consequence: (tiers) => `${tiers} steps fail until it has a new key.`, press: 'to paste one' },
  'chatgpt-sign-in': { argv: () => ['settings', 'chatgpt', 'login'], words: () => 'sign in to ChatGPT', consequence: (tiers) => `${tiers} steps fail until you sign in.`, press: 'to sign in' },
  'phantom-sign-in': { argv: () => ['login'], words: () => 'sign in to Phantom AI', consequence: (tiers) => `${tiers} steps fail until you sign in.`, press: 'to sign in' },
  'no-phantom-key': { argv: () => ['login'], words: () => 'sign in to Phantom AI', consequence: () => 'Every step goes to Frontier until you sign in.', press: 'to sign in' },
};

const NO_PHANTOM_KEY: RoutingProblem = { kind: 'no-phantom-key', account: '', label: 'Phantom AI', tiers: [], what: 'not signed in' };

const twoDigits = (n: number) => String(n).padStart(2, '0');

const clock = (at: Date) => `${twoDigits(at.getHours())}:${twoDigits(at.getMinutes())}`;

function refusedAt(account: string, records: RequestRecord[], routingSavedAt: Date | null): Date | null {
  const last = records.filter((record) => record.account === account).at(-1);
  if (!last || (last.status !== 401 && last.status !== 403)) return null;
  const at = new Date(last.at);
  return routingSavedAt && routingSavedAt > at ? null : at;
}

function problemOf(view: AccountView, records: RequestRecord[], routingSavedAt: Date | null): Pick<RoutingProblem, 'kind' | 'what'> | null {
  if (view.kind === PHANTOM_AI.provider) return view.state.ready ? null : { kind: 'phantom-sign-in', what: view.state.word };
  if (view.kind === CHATGPT_PLAN.provider) return view.state.ready ? null : { kind: 'chatgpt-sign-in', what: view.state.word };
  if (!view.state.ready) return { kind: 'no-key', what: view.state.word };
  const refused = refusedAt(view.name, records, routingSavedAt);
  return refused ? { kind: 'refused-key', what: `refused its key at ${clock(refused)}` } : null;
}

function lastDayNumbers(records: RequestRecord[], now: Date): LastDayNumbers | null {
  const report = summarize(records, parseSince('1d', now));
  return report.requests ? { requests: report.requests, movedUp: report.tiers.frontier } : null;
}

export function timeAgo(then: Date, now: Date): string {
  const minutes = Math.floor((now.getTime() - then.getTime()) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / (24 * 60))}d ago`;
}

function routingOf({ settings, catalog, records, routingSavedAt, phantomKeyFrom, now }: HomeInputs): HomeScreen['routing'] {
  if (settings.problem) return { status: { kind: 'unreadable', problem: settings.problem }, tiers: [], lastDay: null };
  const config = settings.config;
  if (!config) return { status: { kind: 'not-set-up' }, tiers: [], lastDay: null };
  const recent = records.filter((record) => now.getTime() - Date.parse(record.at) < 24 * 3600_000);
  const views = settings.accounts;
  const accountProblems = views.flatMap((view): RoutingProblem[] => {
    const tiers = TIERS.filter((tier) => config.tiers[tier].account === view.name);
    const problem = tiers.length ? problemOf(view, recent, routingSavedAt) : null;
    return problem ? [{ ...problem, account: view.name, label: accountLabel(catalog, config.accounts, view.name), tiers }] : [];
  });
  if (!phantomKeyFrom) accountProblems.push(NO_PHANTOM_KEY);
  const problems = accountProblems.sort((a, b) => Number(b.kind === 'no-key') - Number(a.kind === 'no-key'));
  const tiers = TIERS.map((tier): TierRow => {
    return {
      tier,
      model: shown(config.tiers[tier].model),
      account: accountLabel(catalog, config.accounts, config.tiers[tier].account),
      problem: problems.find((problem) => problem.tiers.includes(tier)) ?? null,
    };
  });
  return { status: problems.length ? { kind: 'problems', problems } : { kind: 'ready' }, tiers, lastDay: lastDayNumbers(records, now) };
}

function whyAgentsCantStart(status: RoutingStatus): string | null {
  switch (status.kind) {
    case 'ready':
      return null;
    case 'problems':
      return status.problems.some((problem) => problem.kind === 'no-key') ? 'add a key first' : null;
    case 'not-set-up':
      return 'set up routing first';
    case 'unreadable':
      return 'local.json does not read';
    default: {
      const unhandled: never = status;
      return unhandled;
    }
  }
}

function keysOf(status: RoutingStatus, agentRows: HomeRow[]): HomeKey[] {
  const settings: HomeAction = { kind: 'settings' };
  const report: HomeAction = { kind: 'report' };
  const help: HomeAction = { kind: 'help' };
  if (status.kind === 'not-set-up' || status.kind === 'unreadable') {
    return [
      { key: '↵', words: status.kind === 'not-set-up' ? 'set up' : 'open settings', action: null, shown: true },
      { key: 'r', words: 'report', action: report, shown: status.kind === 'unreadable' },
      { key: '?', words: 'help', action: help, shown: true },
      { key: 'q', words: 'quit', action: null, shown: true },
    ];
  }
  const count = agentRows.length;
  const first = status.kind === 'problems' ? status.problems[0] : null;
  const fix = first ? FIXES[first.kind] : null;
  return [
    ...(first && fix ? [{ key: 'k', words: fix.words(first.label), action: { kind: 'fix', argv: fix.argv(first.account) } as HomeAction, shown: true }] : []),
    { key: '↑↓', words: 'move', action: null, shown: !first && count > 1 },
    { key: '↵', words: 'start', action: null, shown: count > 0 },
    { key: count === 1 ? '1' : `1-${count}`, words: 'start', action: null, shown: !first && count > 0 },
    { key: 's', words: 'settings', action: settings, shown: true },
    { key: 'r', words: 'report', action: report, shown: true },
    { key: '?', words: 'help', action: help, shown: !first },
    { key: 'q', words: 'quit', action: null, shown: true },
  ];
}

export function homeScreen(inputs: HomeInputs): HomeScreen {
  const { agents, lastRun, phantomKeyFrom, now } = inputs;
  const routing = routingOf(inputs);
  const routed = agents.start.flatMap((agent) => (isRoutedAgent(agent.id) ? [{ agent: agent.id, name: agent.name }] : []));
  const lastUsed = lastRun ? routed.find((agent) => agent.agent === lastRun.agent) : undefined;
  const inOrder = lastUsed ? [lastUsed, ...routed.filter((agent) => agent !== lastUsed)] : routed;
  const agentRows: HomeRow[] = inOrder.map((agent, index) => ({
    key: String(index + 1),
    label: agent.name,
    hint: agent === lastUsed && lastRun ? `last used ${timeAgo(lastRun.startedAt, now)}` : '',
    action: { kind: 'start', agent: agent.agent },
  }));
  const cantStart = whyAgentsCantStart(routing.status);
  const rows = routing.status.kind === 'not-set-up' ? [SET_UP] : routing.status.kind === 'unreadable' ? [OPEN_SETTINGS] : cantStart ? [] : agentRows;
  return {
    version: VERSION,
    phantomKeyFrom,
    routing,
    rows,
    agents: { rows: agentRows, selectable: !cantStart, aside: cantStart ?? '', alsoFound: agents.found.map((agent) => agent.name) },
    keys: keysOf(routing.status, cantStart ? [] : agentRows),
  };
}

function phantomKeyWords(from: PhantomKeyFrom | null): string {
  switch (from) {
    case 'phantom login':
      return 'Phantom AI signed in';
    case 'PHANTOM_API_KEY':
    case 'PHANTOM_KEY_NAME':
      return `Phantom AI key from ${from}`;
    case null:
      return 'Phantom AI not signed in';
    default: {
      const unhandled: never = from;
      return unhandled;
    }
  }
}

export const homeHeaderStatus = (home: HomeScreen) => `v${home.version} · ${phantomKeyWords(home.phantomKeyFrom)}`;

export const homeEndColumn = (columns: number) => Math.max(40, Math.min(columns, 98));

const LABEL_WIDTH = 11;

const CHOICE_WIDTH = 38;

function rule(p: Paint, end: number, heading: string, aside = '', paintAside: (s: string) => string = p.muted): string {
  const left = heading ? `  ${heading} ` : '  ';
  const room = end - left.length - 4;
  const shownAside = aside && room > 4 ? cut(aside, room) : '';
  const dashes = end - left.length - (shownAside ? shownAside.length + 1 : 0);
  return `  ${heading ? `${p.bold(p.muted(heading))} ` : ''}${p.dim('─'.repeat(Math.max(3, dashes)))}${shownAside ? ` ${paintAside(shownAside)}` : ''}`;
}

function statusAside(p: Paint, status: RoutingStatus): [string, (s: string) => string] {
  switch (status.kind) {
    case 'ready':
      return ['✓ ready', p.green];
    case 'problems':
      return [status.problems.length === 1 ? '! 1 problem' : `! ${status.problems.length} problems`, p.yellow];
    case 'not-set-up':
      return ['! not set up', p.yellow];
    case 'unreadable':
      return ['! local.json does not read', p.yellow];
    default: {
      const unhandled: never = status;
      return unhandled;
    }
  }
}

const listed = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

function tierLine(p: Paint, row: TierRow, end: number, anyProblem: boolean): string {
  const room = end - 2 - LABEL_WIDTH;
  const note = row.problem ? `✗ ${row.problem.what}` : anyProblem ? '✓' : TIER_PURPOSE[row.tier];
  const noteNeeded = row.problem !== null || anyProblem;
  const account = cut(row.account, Math.max(8, room - 18));
  const model = cutMiddle(row.model, Math.max(12, room - 3 - account.length - (noteNeeded ? 2 + note.length : 0)));
  const choiceLength = model.length + 3 + account.length;
  const pad = Math.max(2, Math.min(CHOICE_WIDTH - choiceLength, room - choiceLength - note.length));
  const noteRoom = room - choiceLength - pad;
  const shownNote = noteNeeded ? cut(note, noteRoom) : noteRoom >= 8 ? cut(note, noteRoom) : '';
  const painted = row.problem ? p.red(shownNote) : anyProblem ? p.green(shownNote) : p.muted(shownNote);
  return `  ${p.muted(TIER_NAME[row.tier].padEnd(LABEL_WIDTH))}${p.bold(model)} ${p.muted('·')} ${account}${shownNote ? `${' '.repeat(pad)}${painted}` : ''}`;
}

function withKey(p: Paint, line: string, key: string): string {
  const at = line.lastIndexOf(` ${key} `);
  return at === -1 ? p.muted(line) : `${p.muted(line.slice(0, at + 1))}${p.bold(p.white(key))}${p.muted(line.slice(at + 2))}`;
}

function consequenceLines(p: Paint, problem: RoutingProblem, first: boolean, end: number): string[] {
  const fix = FIXES[problem.kind];
  const tiers = listed(problem.tiers.map((tier) => TIER_NAME[tier]));
  const [key, press] = first ? ['k', `Press k ${fix.press}.`] : ['s', 'Press s for settings.'];
  return fitLine(`${' '.repeat(2 + LABEL_WIDTH)}${fix.consequence(tiers)} ${press}`, end)
    .split('\n')
    .map((line) => withKey(p, line, key));
}

function routingLines(home: HomeScreen, p: Paint, end: number, selected: number): string[] {
  const { status, tiers, lastDay } = home.routing;
  const problems = status.kind === 'problems' ? status.problems : [];
  const lines = [rule(p, end, 'ROUTING', ...statusAside(p, status))];
  for (const row of tiers) {
    lines.push(tierLine(p, row, end, problems.length > 0));
    const problem = row.problem && row.problem.tiers[0] === row.tier ? row.problem : null;
    if (problem) lines.push(...consequenceLines(p, problem, problem === problems[0], end));
  }
  for (const problem of problems.filter((each) => each.tiers.length === 0)) {
    lines.push(`  ${p.muted(problem.label.padEnd(LABEL_WIDTH))}${p.red(`✗ ${problem.what}`)}`);
    lines.push(...consequenceLines(p, problem, problem === problems[0], end));
  }
  if (status.kind === 'not-set-up') {
    lines.push(...fitLine('  No routing yet. Choose your accounts and a model for each tier.', end).split('\n'));
    lines.push(rowLine(p, SET_UP, selected === 0, true, end, SET_UP.label.length + 2));
  }
  if (status.kind === 'unreadable') {
    lines.push(...fitLine(`  ${status.problem}`, end).split('\n'));
    lines.push(rowLine(p, OPEN_SETTINGS, selected === 0, true, end, OPEN_SETTINGS.label.length + 2));
  }
  if (lastDay) {
    const requests = `${lastDay.requests} ${lastDay.requests === 1 ? 'request' : 'requests'}`;
    lines.push(`  ${p.muted('24 hours'.padEnd(LABEL_WIDTH))}${requests} ${p.muted('·')} ${lastDay.movedUp} moved up to Frontier`);
  }
  return lines;
}

function rowLine(p: Paint, row: HomeRow, isSelected: boolean, selectable: boolean, end: number, labelWidth: number): string {
  const label = cut(row.label, Math.max(4, end - 9)).padEnd(labelWidth);
  const hintRoom = end - 7 - labelWidth;
  const hint = row.hint && hintRoom > 4 ? p.muted(cut(row.hint, hintRoom)) : '';
  if (!selectable) return `    ${p.muted(`${row.key}  ${label.trimEnd()}`)}`;
  if (isSelected) return `  ${p.lime(p.bold(`▸ ${row.key}`))}  ${p.bold(label)}${hint}`.trimEnd();
  return `    ${p.muted(row.key)}  ${label}${hint}`.trimEnd();
}

function agentLines(home: HomeScreen, p: Paint, end: number, selected: number): string[] {
  const { rows, selectable, aside, alsoFound } = home.agents;
  const labelWidth = Math.max(0, ...rows.map((row) => row.label.length)) + 4;
  const also = alsoFound.length ? fitLine(`       Also on this computer: ${listed(alsoFound)}. Phantom can't start ${alsoFound.length === 1 ? 'it' : 'these'} yet.`, end).split('\n').map(p.muted) : [];
  return [
    rule(p, end, 'AGENTS', aside),
    ...rows.map((row, index) => rowLine(p, row, selectable && index === selected, selectable, end, labelWidth)),
    ...(rows.length ? [] : fitLine(`    ${NO_AGENT}`, end).split('\n')),
    ...also,
  ];
}

const DROPPED_FIRST = ['?', 'r', '↑↓', 's'];

function keysLine(home: HomeScreen, p: Paint, end: number): string {
  let keys = home.keys.filter((key) => key.shown);
  const width = (list: HomeKey[]) => 2 + list.reduce((sum, key, index) => sum + (index ? 2 : 0) + key.key.length + 1 + key.words.length, 0);
  for (const drop of [...DROPPED_FIRST, ...keys.filter((key) => /^1/.test(key.key)).map((key) => key.key)]) {
    if (width(keys) <= end) break;
    keys = keys.filter((key) => key.key !== drop);
  }
  return `  ${keys.map((key) => `${p.bold(p.white(key.key))} ${p.muted(key.words)}`).join('  ')}`;
}

export function homeLines(home: HomeScreen, selected: number, p: Paint, columns: number): string[] {
  const end = homeEndColumn(columns);
  return [...routingLines(home, p, end, selected), '', ...agentLines(home, p, end, selected), '', `  ${p.dim('─'.repeat(end - 2))}`, keysLine(home, p, end)];
}
