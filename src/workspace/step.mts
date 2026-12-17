import { matching } from '../core/pick.mts';
import type { Agent } from '../agents/command.mts';
import { isRoutedAgent } from '../agents/found.mts';
import {
  CHECKBOX_ROW,
  TIER_ROW_NAMES,
  USAGE_DAYS,
  providerOfTarget,
  reportLines,
  sortOptionsForTier,
  type ConnectableProvider,
  type ModelOptions,
  type Option,
  type TierRow,
  type UsageDays,
  type WorkspaceData,
} from './data.mts';
import { consentFits } from './consent.mts';
import { movePicker, pickerHints, pickerView, type PickerFocus } from './picker.mts';
import { FIRST_SCOPE, highlightedIn, type Scope } from './scope.mts';
import type { Provider } from '../cli/accounts.mts';
import { CHATGPT_PLAN, PHANTOM_AI } from '../local/accounts.mts';
import { SENSITIVITIES, TIER_NAME, type Sensitivity } from '../local/config.mts';
import { shown } from '../local/keys.mts';

export const TABS = ['agent', 'providers', 'settings', 'report'] as const;
export type Tab = (typeof TABS)[number];

export const SETTINGS_ROWS = ['standard', 'frontier', 'sensitivity', 'log', 'improve-ai-model'] as const;
export type SettingsRow = (typeof SETTINGS_ROWS)[number];
export type ModelTierRow = 'standard' | 'frontier';

export type NamedKey = 'up' | 'down' | 'left' | 'right' | 'enter' | 'escape' | 'backspace' | 'tab' | 'shift-tab' | 'ctrl-c' | 'ctrl-s' | 'ctrl-k';
export type KeyPress = { key: NamedKey } | { text: string };

export type AccountAction = 'connect' | 'keychain' | 'remove' | 'sign-in' | 'sign-out' | 'browse-free';

export type Focus =
  | { at: 'row'; value: string }
  | { at: 'add-button' }
  | { at: 'filter' }
  | { at: 'sign-in-before-launch'; agent: Agent; name: string }
  | { at: 'add-provider'; option: string | null; filter: string; prevFilter: string }
  | { at: 'action'; account: string; action: AccountAction }
  | { at: 'textbox'; account: string; purpose: 'key' | 'keychain'; text: string; pending?: ConnectableProvider; returnFilter?: string; catalogFilter?: string }
  | { at: 'pick-tier'; account: string; label: string; choice: 'standard' | 'frontier' | 'done' }
  | (PickerFocus & { at: 'dropdown'; row: ModelTierRow })
  | { at: 'confirm'; ask: { improveAiModel: true }; yes: boolean }
  | { at: 'confirm-account'; account: string; action: 'remove' | 'sign-out'; yes: boolean }
  | { at: 'help'; backTo: Focus }
  | { at: 'report-tab' }
  | { at: 'range' }
  | { at: 'report'; top: number };

export type Size = { columns: number; rows: number };

export type CommandResult = { argv: string[]; code: number; output: string };

export type TransientStatus = { text: string; tone: 'good' | 'warn' };

export type OAuthSession = {
  account: string;
  label: string;
  kind: 'phantom' | 'chatgpt';
  url?: string;
  code?: string;
};

export type WorkspaceState = {
  data: WorkspaceData;
  size: Size;
  tab: Tab;
  focus: Focus;
  filter: string;
  preferredAgent?: Agent;
  pendingTiers: Partial<Record<ModelTierRow, string>>;
  models: ModelOptions;
  usageDays: UsageDays;
  running: string[] | null;
  addingAccount: string | null;
  oauth: OAuthSession | null;
  transientStatus: TransientStatus | null;
  result: CommandResult | null;
};

export type Effect =
  | { type: 'none' }
  | { type: 'run'; argv: string[] }
  | { type: 'run-with-input'; argv: string[]; input: string }
  | { type: 'start-oauth'; kind: 'phantom' | 'chatgpt'; account: string; label: string }
  | { type: 'cancel-oauth' }
  | { type: 'hand-back'; argv: string[] }
  | { type: 'start-agent'; agent: Agent }
  | { type: 'load-models' }
  | { type: 'reload' }
  | { type: 'exit'; code: number };

type Step = { state: WorkspaceState; effect: Effect };

const NONE: Effect = { type: 'none' };
const MODEL_ROWS: readonly ModelTierRow[] = ['standard', 'frontier'];
const DAY_INDEX = (d: UsageDays) => USAGE_DAYS.indexOf(d);

export const tooSmall = (size: Size) => size.columns < 60 || size.rows < 16;

export const commandLine = (argv: string[]) => ['phantom', ...argv].map(shown).join(' ');

const RESULT_DETAIL_LINES = 8;

const SETTING_SAVED_NAMES: Record<string, string> = {
  ...TIER_ROW_NAMES,
  log: 'Local request log',
};

const savedRows = (argv: string[]): string[] => (argv[0] === 'settings' ? SETTINGS_ROWS.filter((row) => argv.includes(`--${row}`)) : []);

function unlistedTiers(models: ModelOptions, argv: string[]): ModelTierRow[] {
  if (models.status !== 'ready') return [];
  const listed = new Set(models.options.map((option) => option.value));
  return MODEL_ROWS.filter((row) => {
    const at = argv.indexOf(`--${row}`);
    const value = at === -1 ? undefined : argv[at + 1];
    return value !== undefined && !value.startsWith('phantom:') && !listed.has(value);
  });
}

function inWords(names: string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

export function resultText(result: CommandResult): { headline: string; details: string[] } {
  const paragraphs = paragraphsOutcomeFirst(result);
  const saved = result.code === 0 ? savedRows(result.argv) : [];
  if (saved.length) {
    const said = paragraphs.flatMap((paragraph, k) => (k === 0 ? paragraph : ['', ...paragraph]));
    return { headline: `Saved ${inWords(saved.map((row) => SETTING_SAVED_NAMES[row] ?? row))}.`, details: said.slice(0, RESULT_DETAIL_LINES) };
  }
  if (!paragraphs.length) return { headline: result.code === 0 ? 'Done.' : `Stopped with exit code ${result.code}.`, details: [] };
  const [[headline, ...restOfParagraph], ...others] = paragraphs;
  const otherLines = others.flatMap((paragraph) => ['', ...paragraph]);
  const details = restOfParagraph.length ? [...restOfParagraph, ...otherLines] : otherLines.slice(1);
  return { headline, details: details.slice(0, RESULT_DETAIL_LINES) };
}

function paragraphsOutcomeFirst(result: CommandResult): string[][] {
  const paragraphs = result.output
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => paragraph.split('\n'));
  const outcome = result.code === 0 ? paragraphs.length - 1 : 0;
  return paragraphs.length ? [paragraphs[outcome], ...paragraphs.filter((_, k) => k !== outcome)] : [];
}

export const reportWidth = (size: Size) => Math.max(20, size.columns - 4);

export function reportLayout(size: Size) {
  const topPad = size.rows >= 24 ? 1 : 0;
  const bodyRows = Math.max(6, size.rows - 4 - topPad);
  const kpiRows = size.columns >= 80 ? 2 : 3;
  const headerRows = 2 + kpiRows;
  const free = Math.max(3, bodyRows - headerRows);
  const chartHeight = free >= 12 ? Math.min(9, Math.max(7, Math.floor(free * 0.45))) : 0;
  const chartGap = chartHeight > 0 ? 1 : 0;
  const linesHeight = Math.max(2, free - chartHeight - chartGap);
  return { chartHeight, linesHeight };
}

export function reportRows(size: Size, lineCount: number) {
  const { linesHeight } = reportLayout(size);
  return lineCount > linesHeight ? linesHeight - 1 : linesHeight;
}
export const usageReport = (state: WorkspaceState) => reportLines(state.data.usage[state.usageDays], reportWidth(state.size));
function lastReportTop(state: WorkspaceState) {
  const count = usageReport(state).length;
  return Math.max(0, count - reportRows(state.size, count));
}

export function orderedStartableAgents(data: WorkspaceData) {
  const startable = data.agents.filter((a) => a.starts);
  const last = data.lastRun?.agent;
  return last ? [...startable.filter((a) => a.agent === last), ...startable.filter((a) => a.agent !== last)] : startable;
}

function firstFocus(state: WorkspaceState): Focus {
  if (state.tab === 'agent') {
    const startable = orderedStartableAgents(state.data);
    if (state.data.configured && !state.data.problem && startable.length) {
      const preferred = startable.find((agent) => agent.installed && agent.agent === state.preferredAgent);
      const selected = preferred ?? startable.find((agent) => agent.installed) ?? startable[0];
      return { at: 'row', value: selected.agent };
    }
    return { at: 'row', value: 'setup-cta' };
  }
  if (state.tab === 'providers') {
    if (state.data.problem) return { at: 'add-button' };
    const rows = visibleAccounts(state);
    return rows.length ? { at: 'row', value: rows[0].name } : { at: 'add-button' };
  }
  if (state.tab === 'settings') return { at: 'row', value: state.pendingTiers.standard ? 'frontier' : 'standard' };
  return { at: 'report-tab' };
}

export function startState(data: WorkspaceData, size: Size, initialTab: Tab = 'agent'): WorkspaceState {
  const base: WorkspaceState = {
    data,
    size,
    tab: initialTab,
    focus: { at: 'row', value: 'standard' },
    filter: '',
    pendingTiers: {},
    models: { status: 'idle' },
    usageDays: '1',
    running: null,
    addingAccount: null,
    oauth: null,
    transientStatus: null,
    result: null,
  };
  return { ...base, focus: firstFocus(base) };
}

const isKey = (press: KeyPress, ...names: NamedKey[]) => 'key' in press && names.includes(press.key);
const typed = (press: KeyPress) => ('text' in press ? press.text.replace(/[\x00-\x1f\x7f]/g, '') : '');

export function visibleAccounts(state: WorkspaceState): Provider[] {
  const needle = state.filter.trim().toLowerCase();
  if (!needle) return state.data.providers;
  return state.data.providers.filter((p) => [p.name, p.label, p.state.word, p.from ?? ''].some((field) => field.toLowerCase().includes(needle)));
}

export function accountActions(provider: Provider): AccountAction[] {
  if (provider.kind === CHATGPT_PLAN.provider) return provider.from === null ? ['sign-in'] : ['sign-out'];
  if (provider.kind === PHANTOM_AI.provider) return !provider.hasKey ? ['sign-in'] : provider.state.ready ? ['browse-free', 'sign-out'] : ['sign-out'];
  return provider.source === null || provider.source.from === 'env' ? ['connect', 'keychain'] : ['connect', 'keychain', 'remove'];
}

export const rowValue = (state: WorkspaceState, row: SettingsRow): string => {
  if (row === 'standard' || row === 'frontier') return state.pendingTiers[row] ?? state.data.saved[row];
  if (row === 'log') return state.data.localLog ? 'on' : 'off';
  return state.data.saved[row as TierRow];
};

export const modelPool = (state: WorkspaceState): Option[] => (state.models.status === 'ready' ? state.models.options : []);

export function connectableOptions(state: WorkspaceState, filter = ''): Option[] {
  const readyNames = new Set(state.data.providers.filter((p) => p.state.ready).map((p) => p.name));
  const options: Option[] = state.data.connectable.map((c) => {
    const connected = readyNames.has(c.name);
    const kind = c.auth === 'oauth' ? 'OAuth' : 'API key';
    const detail = connected ? (c.auth === 'oauth' ? '✓ signed in' : 'key found') : c.auth === 'oauth' ? 'browser sign-in' : (c.host?.replace(/^https?:\/\//, '') ?? c.provider);
    return { value: c.name, label: c.label, hint: `${c.name} · ${kind} · ${detail}` };
  });
  return matching(options, filter);
}

export function tierOptions(state: WorkspaceState, row: ModelTierRow, account?: string): Option[] {
  const options = modelPool(state);
  return sortOptionsForTier(account ? options.filter(option => option.value.startsWith(account + ':')) : options, row);
}

function rowsOf(state: WorkspaceState): string[] {
  if (state.data.problem && state.tab !== 'report' && state.tab !== 'agent') return [];
  switch (state.tab) {
    case 'agent': {
      if (state.data.problem) return ['setup-cta'];
      const agents = orderedStartableAgents(state.data).map((agent) => agent.agent);
      return state.data.configured ? agents : [...agents, 'setup-cta'];
    }
    case 'providers':
      return visibleAccounts(state).map((p) => p.name);
    case 'settings':
      return [...SETTINGS_ROWS];
    case 'report':
      return [...USAGE_DAYS];
  }
}

const at = (state: WorkspaceState, focus: Focus): Step => ({ state: { ...state, focus }, effect: NONE });
const run = (state: WorkspaceState, argv: string[], effect: Effect, addingAccount: string | null = null): Step => ({ state: { ...state, running: argv, addingAccount }, effect });

function switchTab(state: WorkspaceState, to: Tab): Step {
  if (to === state.tab) return { state, effect: NONE };
  const next: WorkspaceState = { ...state, tab: to };
  return { state: { ...next, focus: firstFocus(next) }, effect: NONE };
}

function nextTab(state: WorkspaceState, by: -1 | 1): Step {
  const index = TABS.indexOf(state.tab);
  return switchTab(state, TABS[(index + by + TABS.length) % TABS.length]);
}

function openAddProvider(state: WorkspaceState, filter = ''): Step {
  const options = connectableOptions(state, filter);
  return at(state, { at: 'add-provider', option: options[0]?.value ?? null, filter, prevFilter: state.filter });
}

function startOAuth(state: WorkspaceState, account: string, label: string, kind: 'phantom' | 'chatgpt', adding: string | null): Step {
  return {
    state: {
      ...state,
      focus: { at: 'row', value: account },
      addingAccount: adding,
      oauth: { account, label, kind },
    },
    effect: { type: 'start-oauth', kind, account, label },
  };
}

function openProviderDropdown(state: WorkspaceState, account: string, row: ModelTierRow, scope: Scope = FIRST_SCOPE): Step {
  const base: WorkspaceState = { ...state, tab: 'settings' };
  const loaded = tierOptions(base, row, account);
  const opened: WorkspaceState = {
    ...base,
    focus: { at: 'dropdown', row, option: loaded[0]?.value ?? null, filter: '', scope, account },
  };
  if (state.models.status === 'idle') return { state: { ...opened, models: { status: 'loading' } }, effect: { type: 'load-models' } };
  return { state: opened, effect: NONE };
}

export const canTurnOnImproveAiModel = (state: WorkspaceState) => state.data.phantomKeyFound;

function instantSaveTier(state: WorkspaceState, row: ModelTierRow, value: string): Step {
  if (state.data.saved.standard) {
    const argv = ['settings', `--${row}`, value];
    return run({ ...state, focus: { at: 'row', value: row } }, argv, { type: 'run', argv });
  }
  const pendingTiers = { ...state.pendingTiers, [row]: value };
  const other: ModelTierRow = row === 'standard' ? 'frontier' : 'standard';
  if (pendingTiers.standard && pendingTiers.frontier) {
    const argv = ['settings', '--standard', pendingTiers.standard, '--frontier', pendingTiers.frontier];
    return run({ ...state, pendingTiers, focus: { at: 'row', value: row } }, argv, { type: 'run', argv });
  }
  return {
    state: {
      ...state,
      pendingTiers,
      focus: { at: 'row', value: other },
      transientStatus: { text: `Pick ${TIER_NAME[other]} to save`, tone: 'warn' },
    },
    effect: NONE,
  };
}

function cycleSensitivity(state: WorkspaceState): Step {
  const current = rowValue(state, 'sensitivity') as Sensitivity;
  const next = SENSITIVITIES[(SENSITIVITIES.indexOf(current) + 1) % SENSITIVITIES.length];
  const argv = ['settings', '--sensitivity', next];
  return run(state, argv, { type: 'run', argv });
}

function toggleLog(state: WorkspaceState): Step {
  const next = state.data.localLog ? 'off' : 'on';
  const argv = ['settings', '--log', next];
  return run(state, argv, { type: 'run', argv });
}

function toggleImproveAiModel(state: WorkspaceState): Step {
  const currentlyOn = rowValue(state, CHECKBOX_ROW) === 'on';
  if (currentlyOn) {
    const argv = ['settings', '--improve-ai-model', 'off'];
    return run(state, argv, { type: 'run', argv });
  }
  if (!canTurnOnImproveAiModel(state)) {
    return { state: { ...state, transientStatus: { text: 'Sign in to Phantom AI first', tone: 'warn' } }, effect: NONE };
  }
  if (!consentFits(state.data.improveAiModelAsk, state.size)) {
    return { state: { ...state, transientStatus: { text: 'Make the window taller to read what Improve AI model shares', tone: 'warn' } }, effect: NONE };
  }
  return at(state, { at: 'confirm', ask: { improveAiModel: true }, yes: false });
}

function triggerProviderAction(state: WorkspaceState, account: string, action: AccountAction): Step {
  const provider = state.data.providers.find((p) => p.name === account);
  if (!provider) return { state, effect: NONE };
  switch (action) {
    case 'connect':
      return at(state, { at: 'textbox', account, purpose: 'key', text: '' });
    case 'keychain':
      return at(state, { at: 'textbox', account, purpose: 'keychain', text: '' });
    case 'remove':
      return at(state, { at: 'confirm-account', account, action: 'remove', yes: false });
    case 'sign-in':
      return startOAuth(state, account, provider.label, provider.kind === PHANTOM_AI.provider ? 'phantom' : 'chatgpt', null);
    case 'sign-out':
      return at(state, { at: 'confirm-account', account, action: 'sign-out', yes: false });
    case 'browse-free':
      return openProviderDropdown(state, account, 'standard', 'phantom:free');
  }
}

function openSetup(state: WorkspaceState): Step {
  if (state.data.problem) return switchTab(state, 'providers');
  if (state.data.providers.some((provider) => provider.state.ready)) return switchTab(state, 'settings');
  return openAddProvider({ ...state, tab: 'providers', filter: '' });
}

function onRow(state: WorkspaceState, value: string, press: KeyPress): Step {
  const rows = rowsOf(state);
  const index = rows.indexOf(value);

  if (isKey(press, 'up')) {
    if (index > 0) return at(state, { at: 'row', value: rows[index - 1] });
    return { state, effect: NONE };
  }
  if (isKey(press, 'down')) {
    if (index < rows.length - 1) return at(state, { at: 'row', value: rows[index + 1] });
    if (state.tab === 'providers' && !state.data.problem) return at(state, { at: 'add-button' });
    return { state, effect: NONE };
  }

  const pressedSpace = 'text' in press && press.text === ' ';
  if (state.tab === 'settings') {
    if (value === 'sensitivity' && (isKey(press, 'enter') || pressedSpace)) return cycleSensitivity(state);
    if (value === 'log' && (isKey(press, 'enter') || pressedSpace)) return toggleLog(state);
    if (value === CHECKBOX_ROW && (isKey(press, 'enter') || pressedSpace)) return toggleImproveAiModel(state);
  }

  if (!isKey(press, 'enter')) return { state, effect: NONE };

  if (state.tab === 'agent') {
    if (value === 'setup-cta') return openSetup(state);
    const agent = state.data.agents.find((a) => a.agent === value);
    if (agent?.installed && agent.starts && isRoutedAgent(agent.agent)) {
      if (!agent.routesHere) return openSetup({ ...state, preferredAgent: agent.agent });
      if (!state.data.phantomKeyFound) return at(state, { at: 'sign-in-before-launch', agent: agent.agent, name: agent.name });
      return { state, effect: { type: 'start-agent', agent: agent.agent } };
    }
    return { state, effect: NONE };
  }

  if (state.tab === 'providers') {
    const provider = state.data.providers.find((p) => p.name === value);
    if (!provider) return { state, effect: NONE };
    return at(state, { at: 'action', account: value, action: accountActions(provider)[0] });
  }

  if (state.tab === 'settings') {
    const row = value as ModelTierRow;
    if (!MODEL_ROWS.includes(row)) return { state, effect: NONE };
    if (!modelPool(state).length && !state.data.providers.some((provider) => provider.state.ready)) {
      const own = providerNeedingConnection(state, row);
      return own ? triggerProviderAction({ ...state, tab: 'providers' }, own.name, accountActions(own)[0]) : openAddProvider({ ...state, tab: 'providers' });
    }
    const opened: WorkspaceState = {
      ...state,
      focus: { at: 'dropdown', row, option: rowValue(state, row) || null, filter: '', scope: FIRST_SCOPE },
    };
    if (state.models.status === 'idle') return { state: { ...opened, models: { status: 'loading' } }, effect: { type: 'load-models' } };
    const first = tierOptions(opened, row)[0]?.value ?? null;
    return { state: { ...opened, focus: { ...opened.focus, option: rowValue(state, row) || first } as Focus }, effect: NONE };
  }

  return { state, effect: NONE };
}

function providerNeedingConnection(state: WorkspaceState, row: ModelTierRow): Provider | undefined {
  const target = rowValue(state, row);
  const provider = target ? providerOfTarget(target, state.data.providers) : undefined;
  return provider && !provider.state.ready ? provider : undefined;
}

function onAddButton(state: WorkspaceState, press: KeyPress): Step {
  const rows = visibleAccounts(state);
  if (isKey(press, 'up')) return rows.length ? at(state, { at: 'row', value: rows[rows.length - 1].name }) : { state, effect: NONE };
  if (isKey(press, 'enter')) return openAddProvider(state);
  return { state, effect: NONE };
}

function onAction(state: WorkspaceState, focus: Extract<Focus, { at: 'action' }>, press: KeyPress): Step {
  const provider = state.data.providers.find((p) => p.name === focus.account);
  if (!provider) return at(state, firstFocus(state));
  const actions = accountActions(provider);
  const index = actions.indexOf(focus.action);
  if (isKey(press, 'left')) return at(state, { ...focus, action: actions[(index + actions.length - 1) % actions.length] });
  if (isKey(press, 'right')) return at(state, { ...focus, action: actions[(index + 1) % actions.length] });
  if (isKey(press, 'up', 'escape')) return at(state, { at: 'row', value: focus.account });
  if (!isKey(press, 'enter')) return { state, effect: NONE };
  return triggerProviderAction(state, focus.account, focus.action);
}

function onFilter(state: WorkspaceState, press: KeyPress): Step {
  const rows = visibleAccounts(state);
  if (isKey(press, 'escape')) {
    if (state.filter) return { state: { ...state, filter: '' }, effect: NONE };
    return rows.length ? at(state, { at: 'row', value: rows[0].name }) : at(state, { at: 'add-button' });
  }
  if (isKey(press, 'enter')) return rows.length ? at(state, { at: 'row', value: rows[0].name }) : openAddProvider(state, state.filter);
  if (isKey(press, 'down')) return rows.length ? at(state, { at: 'row', value: rows[0].name }) : at(state, { at: 'add-button' });
  if (isKey(press, 'backspace')) return { state: { ...state, filter: state.filter.slice(0, -1) }, effect: NONE };
  if (!('text' in press)) return { state, effect: NONE };
  const filtered = { ...state, filter: state.filter + typed(press) };
  if (!visibleAccounts(filtered).length) return openAddProvider({ ...state, filter: '' }, filtered.filter);
  return { state: filtered, effect: NONE };
}

function onAddProvider(state: WorkspaceState, focus: Extract<Focus, { at: 'add-provider' }>, press: KeyPress): Step {
  const options = connectableOptions(state, focus.filter);
  const index = options.findIndex((o) => o.value === focus.option);
  if (isKey(press, 'escape')) {
    const restored = { ...state, filter: focus.prevFilter };
    const rows = visibleAccounts(restored);
    return at(restored, rows.length ? { at: 'row', value: rows[0].name } : { at: 'add-button' });
  }
  if (isKey(press, 'up')) return options.length ? at(state, { ...focus, option: options[Math.max(0, index - 1)].value }) : { state, effect: NONE };
  if (isKey(press, 'down')) return options.length ? at(state, { ...focus, option: options[Math.min(options.length - 1, index + 1)].value }) : { state, effect: NONE };
  if (isKey(press, 'enter')) {
    const selected = index !== -1 ? state.data.connectable.find((c) => c.name === options[index].value) : undefined;
    if (!selected) return { state, effect: NONE };
    if (selected.auth === 'oauth') {
      return startOAuth(
        { ...state, filter: focus.prevFilter },
        selected.name,
        selected.label,
        selected.provider === PHANTOM_AI.provider ? 'phantom' : 'chatgpt',
        selected.name,
      );
    }
    return at(state, { at: 'textbox', account: selected.name, purpose: 'key', text: '', pending: selected, returnFilter: focus.prevFilter, catalogFilter: focus.filter });
  }
  if (!isKey(press, 'backspace') && !('text' in press)) return { state, effect: NONE };
  const filter = isKey(press, 'backspace') ? focus.filter.slice(0, -1) : focus.filter + typed(press);
  return at(state, { ...focus, filter, option: highlightedIn(connectableOptions(state, filter), focus.option) });
}

function onTextbox(state: WorkspaceState, focus: Extract<Focus, { at: 'textbox' }>, press: KeyPress): Step {
  if (isKey(press, 'escape')) {
    if (focus.pending) return at(state, { at: 'add-provider', option: focus.account, filter: focus.catalogFilter ?? '', prevFilter: focus.returnFilter ?? '' });
    return at(state, { at: 'row', value: focus.account });
  }
  if (isKey(press, 'ctrl-k')) {
    return at(state, { ...focus, purpose: focus.purpose === 'key' ? 'keychain' : 'key', text: '' });
  }
  if (isKey(press, 'backspace')) return at(state, { ...focus, text: focus.text.slice(0, -1) });
  if (!isKey(press, 'enter')) {
    if (!('text' in press)) return { state, effect: NONE };
    if (/[\r\n]/.test(press.text.replace(/[\r\n]+$/, ''))) return { state, effect: NONE };
    return at(state, { ...focus, text: focus.text + typed(press) });
  }
  const text = focus.text.trim();
  if (!text) return { state, effect: NONE };
  const adding = focus.pending ? focus.account : null;
  const back: WorkspaceState = { ...state, filter: focus.returnFilter ?? state.filter, focus: { at: 'row', value: focus.account } };
  if (focus.purpose === 'keychain') {
    const argv = ['settings', 'key', 'use-keychain', focus.account, '--service', text];
    return run(back, argv, { type: 'run', argv }, adding);
  }
  const argv = ['settings', 'key', 'set', focus.account, '--stdin'];
  return run(back, argv, { type: 'run-with-input', argv, input: text }, adding);
}

const PICK_TIER_CHOICES = ['standard', 'frontier', 'done'] as const;

function onPickTier(state: WorkspaceState, focus: Extract<Focus, { at: 'pick-tier' }>, press: KeyPress): Step {
  const index = PICK_TIER_CHOICES.indexOf(focus.choice);
  if (isKey(press, 'left')) return at(state, { ...focus, choice: PICK_TIER_CHOICES[(index + PICK_TIER_CHOICES.length - 1) % PICK_TIER_CHOICES.length] });
  if (isKey(press, 'right')) return at(state, { ...focus, choice: PICK_TIER_CHOICES[(index + 1) % PICK_TIER_CHOICES.length] });
  if (isKey(press, 'escape')) return at(state, { at: 'row', value: focus.account });
  if (!isKey(press, 'enter')) return { state, effect: NONE };
  if (focus.choice === 'done') return at(state, { at: 'row', value: focus.account });
  return openProviderDropdown(state, focus.account, focus.choice);
}

function onDropdown(state: WorkspaceState, focus: Extract<Focus, { at: 'dropdown' }>, press: KeyPress): Step {
  if (isKey(press, 'escape')) return at(state, { at: 'row', value: focus.row });
  const options = tierOptions(state, focus.row, focus.account);
  const next = movePicker(focus, press, options, state.data.providers, rowValue(state, focus.row));
  return next.target ? instantSaveTier(state, focus.row, next.target) : at(state, { ...focus, ...next.focus });
}

function onConfirm(state: WorkspaceState, focus: Extract<Focus, { at: 'confirm' }>, press: KeyPress): Step {
  if (isKey(press, 'left', 'right')) return at(state, { ...focus, yes: !focus.yes });
  const yes = isKey(press, 'enter') && focus.yes;
  const no = isKey(press, 'escape') || (isKey(press, 'enter') && !focus.yes);
  if (yes) {
    const argv = ['settings', '--improve-ai-model', 'on'];
    return run({ ...state, focus: { at: 'row', value: CHECKBOX_ROW } }, argv, { type: 'run', argv });
  }
  return no ? at(state, { at: 'row', value: CHECKBOX_ROW }) : { state, effect: NONE };
}

function onConfirmAccount(state: WorkspaceState, focus: Extract<Focus, { at: 'confirm-account' }>, press: KeyPress): Step {
  if (isKey(press, 'left', 'right')) return at(state, { ...focus, yes: !focus.yes });
  const back: Focus = { at: 'row', value: focus.account };
  const provider = state.data.providers.find((p) => p.name === focus.account);
  if (isKey(press, 'enter') && focus.yes && provider) {
    const argv = focus.action === 'remove' ? ['settings', 'key', 'rm', focus.account] : provider.kind === PHANTOM_AI.provider ? ['logout'] : ['settings', 'chatgpt', 'logout'];
    return run({ ...state, focus: back }, argv, { type: 'run', argv });
  }
  return isKey(press, 'escape', 'enter') ? at(state, back) : { state, effect: NONE };
}

function onRange(state: WorkspaceState, press: KeyPress): Step {
  if (isKey(press, 'up')) return at(state, { at: 'report-tab' });
  const index = DAY_INDEX(state.usageDays);
  if (isKey(press, 'left')) return { state: { ...state, usageDays: USAGE_DAYS[(index + USAGE_DAYS.length - 1) % USAGE_DAYS.length] }, effect: NONE };
  if (isKey(press, 'right')) return { state: { ...state, usageDays: USAGE_DAYS[(index + 1) % USAGE_DAYS.length] }, effect: NONE };
  if (isKey(press, 'down') && lastReportTop(state) > 0) return at(state, { at: 'report', top: 0 });
  return { state, effect: NONE };
}

function onReport(state: WorkspaceState, focus: Extract<Focus, { at: 'report' }>, press: KeyPress): Step {
  if (isKey(press, 'up')) return at(state, focus.top > 0 ? { at: 'report', top: focus.top - 1 } : { at: 'range' });
  if (isKey(press, 'down')) return at(state, { at: 'report', top: Math.min(lastReportTop(state), focus.top + 1) });
  return { state, effect: NONE };
}

export function step(state: WorkspaceState, press: KeyPress): Step {
  if (isKey(press, 'ctrl-c')) return { state, effect: { type: 'exit', code: 130 } };
  if (state.oauth) {
    return isKey(press, 'escape') ? { state, effect: { type: 'cancel-oauth' } } : { state, effect: NONE };
  }
  if (state.running) return { state, effect: NONE };

  const fresh: WorkspaceState = { ...state, result: null, transientStatus: null };
  if (tooSmall(state.size)) return isKey(press, 'escape') || ('text' in press && press.text === 'q') ? { state: fresh, effect: { type: 'exit', code: 0 } } : { state: fresh, effect: NONE };

  const focus = state.focus;

  if (focus.at === 'sign-in-before-launch') {
    if (isKey(press, 'escape')) return at(fresh, { at: 'row', value: focus.agent });
    if (isKey(press, 'enter')) return { state: fresh, effect: { type: 'start-agent', agent: focus.agent } };
    if ('text' in press && press.text === 'q') return { state: fresh, effect: { type: 'exit', code: 0 } };
    return { state: fresh, effect: NONE };
  }
  if (focus.at === 'help') {
    if (isKey(press, 'escape') || ('text' in press && press.text === '?')) return at(fresh, focus.backTo);
    return { state: fresh, effect: NONE };
  }
  if (focus.at === 'filter') return onFilter(fresh, press);
  if (focus.at === 'add-provider') return onAddProvider(fresh, focus, press);
  if (focus.at === 'textbox') return onTextbox(fresh, focus, press);
  if (focus.at === 'pick-tier') return onPickTier(fresh, focus, press);
  if (focus.at === 'dropdown') return onDropdown(fresh, focus, press);
  if (focus.at === 'confirm') return onConfirm(fresh, focus, press);
  if (focus.at === 'confirm-account') return onConfirmAccount(fresh, focus, press);

  if ('text' in press && press.text === 'q') return { state: fresh, effect: { type: 'exit', code: 0 } };
  if ('text' in press && press.text === 'r') return { state: fresh, effect: { type: 'reload' } };
  if ('text' in press && press.text === '?') return at(fresh, { at: 'help', backTo: focus });
  if (focus.at !== 'action' && focus.at !== 'range' && isKey(press, 'left', 'right')) return nextTab(fresh, isKey(press, 'left') ? -1 : 1);
  if (isKey(press, 'tab')) return nextTab(fresh, 1);
  if (isKey(press, 'shift-tab')) return nextTab(fresh, -1);

  if (isKey(press, 'escape')) {
    if (state.tab === 'providers' && focus.at === 'action') return at(fresh, { at: 'row', value: focus.account });
    if (state.tab === 'providers' && state.filter) {
      const cleared = { ...fresh, filter: '' };
      return { state: { ...cleared, focus: firstFocus(cleared) }, effect: NONE };
    }
    if (state.tab === 'report' && focus.at === 'report') return at(fresh, { at: 'range' });
    return state.tab === 'agent' ? { state: fresh, effect: NONE } : switchTab(fresh, 'agent');
  }

  if (state.tab === 'agent' && 'text' in press && /^[1-9]$/.test(press.text)) {
    const startable = orderedStartableAgents(fresh.data);
    const chosen = startable[Number(press.text) - 1];
    if (chosen?.installed) return onRow(fresh, chosen.agent, { key: 'enter' });
    return { state: fresh, effect: NONE };
  }

  if (state.tab === 'providers' && !state.data.problem) {
    if ('text' in press && press.text === '/') return at(fresh, { at: 'filter' });
    if ('text' in press && press.text === 'a') return openAddProvider(fresh);
    const account = focus.at === 'row' ? focus.value : focus.at === 'action' ? focus.account : null;
    if (account && 'text' in press) {
      const provider = fresh.data.providers.find((p) => p.name === account);
      const actions = provider ? accountActions(provider) : [];
      if (press.text === 'm' && provider?.state.ready) {
        return at(fresh, { at: 'pick-tier', account: provider.name, label: provider.label, choice: 'standard' });
      }
      const keyMap: Record<string, AccountAction[]> = {
        c: ['connect', 'sign-in'],
        k: ['keychain'],
        x: ['remove', 'sign-out'],
        f: ['browse-free'],
      };
      const candidates = keyMap[press.text] ?? [];
      const match = candidates.find((a) => actions.includes(a));
      if (match) return triggerProviderAction(fresh, account, match);
    }
  }

  switch (focus.at) {
    case 'row':
      return onRow(fresh, focus.value, press);
    case 'add-button':
      return onAddButton(fresh, press);
    case 'action':
      return onAction(fresh, focus, press);
    case 'report-tab':
      return isKey(press, 'down', 'enter') ? at(fresh, { at: 'range' }) : { state: fresh, effect: NONE };
    case 'range':
      return onRange(fresh, press);
    case 'report':
      return onReport(fresh, focus, press);
  }
}

function focusThatFits(state: WorkspaceState): Focus {
  const focus = state.focus;
  if (focus.at === 'filter' || focus.at === 'add-provider' || focus.at === 'help') return focus;
  const rows = rowsOf(state);
  if (focus.at === 'row' && !rows.includes(focus.value)) return firstFocus(state);
  if (focus.at === 'add-button' && state.tab !== 'providers') return firstFocus(state);
  if ((focus.at === 'action' || (focus.at === 'textbox' && !focus.pending) || focus.at === 'pick-tier') && !state.data.providers.some((p) => p.name === focus.account)) {
    return firstFocus(state);
  }
  if (focus.at === 'action') {
    const provider = state.data.providers.find((p) => p.name === focus.account)!;
    const actions = accountActions(provider);
    if (!actions.includes(focus.action)) return { at: 'action', account: focus.account, action: actions[0] };
  }
  if (focus.at === 'report') {
    const last = lastReportTop(state);
    return last > 0 ? { at: 'report', top: Math.min(focus.top, last) } : { at: 'range' };
  }
  return focus;
}

export function withData(state: WorkspaceState, data: WorkspaceData): WorkspaceState {
  const next = { ...state, data };
  return { ...next, focus: focusThatFits(next) };
}

export function oauthStarted(state: WorkspaceState, info: { url?: string; code?: string }): WorkspaceState {
  if (!state.oauth) return state;
  return { ...state, oauth: { ...state.oauth, ...info } };
}

export function commandDone(state: WorkspaceState, data: WorkspaceData, result: CommandResult): WorkspaceState {
  const clearedPending = result.code === 0 && data.saved.standard ? {} : state.pendingTiers;
  const saved = result.code === 0 ? savedRows(result.argv) : [];
  const headline = resultText(result).headline.replace(/\.$/, '');
  const shortStatus = saved.length ? `Saved ${inWords(saved.map((row) => SETTING_SAVED_NAMES[row] ?? row))}` : headline.length <= 28 ? headline : 'Done';
  const unlisted = result.code === 0 ? unlistedTiers(state.models, result.argv) : [];
  const transientStatus: TransientStatus | null =
    result.code !== 0
      ? null
      : unlisted.length
        ? { text: `! Saved, ${unlisted.map((row) => TIER_ROW_NAMES[row]).join(' and ')} model not in list`, tone: 'warn' }
        : { text: `✓ ${shortStatus}`, tone: 'good' };
  const next = withData(
    {
      ...state,
      pendingTiers: clearedPending,
      running: null,
      addingAccount: null,
      oauth: null,
      result,
      transientStatus,
      models: { status: 'idle' },
    },
    data,
  );
  if (result.code === 0 && !state.data.configured && data.configured && state.preferredAgent) {
    return switchTab(next, 'agent').state;
  }
  if (state.addingAccount && result.code === 0) {
    const added = data.providers.find((p) => p.name === state.addingAccount && p.state.ready);
    if (added) return { ...next, focus: { at: 'pick-tier', account: added.name, label: added.label, choice: 'standard' } };
  }
  if (result.code === 0 && result.argv[0] === 'login' && freshPhantomSignIn(state.data, data) && !data.doNotTrack && data.saved['improve-ai-model'] !== 'on') {
    if (!consentFits(data.improveAiModelAsk, state.size)) {
      return { ...next, tab: 'settings', transientStatus: { text: 'Improve AI model is off. Make the window taller, then turn it on in Settings', tone: 'warn' } };
    }
    return { ...next, tab: 'settings', focus: { at: 'confirm', ask: { improveAiModel: true }, yes: true } };
  }
  return next;
}

const freshPhantomSignIn = (before: WorkspaceData, after: WorkspaceData) => !before.phantomKeyFound && after.phantomKeyFound;

export function effectFailed(state: WorkspaceState, err: unknown): WorkspaceState {
  return {
    ...state,
    running: null,
    addingAccount: null,
    oauth: null,
    transientStatus: null,
    models: state.models.status === 'loading' ? { status: 'idle' } : state.models,
    result: { argv: state.running ?? [], code: 1, output: err instanceof Error ? err.message : String(err) },
  };
}

export function oauthCancelled(state: WorkspaceState): WorkspaceState {
  return {
    ...state,
    oauth: null,
    addingAccount: null,
    running: null,
    transientStatus: { text: 'Sign-in cancelled', tone: 'warn' },
    focus: state.oauth ? { at: 'row', value: state.oauth.account } : firstFocus(state),
  };
}

export function withModels(state: WorkspaceState, models: ModelOptions): WorkspaceState {
  const next = { ...state, models };
  if (state.focus.at === 'dropdown' && !state.focus.option && models.status === 'ready') {
    const options = tierOptions(next, state.focus.row, state.focus.account);
    return { ...next, focus: { ...state.focus, option: pickerView(options, state.data.providers, state.focus).selected } };
  }
  return next;
}

export function resized(state: WorkspaceState, size: Size): WorkspaceState {
  const next = { ...state, size };
  return { ...next, focus: focusThatFits(next) };
}

export function hintText(state: WorkspaceState): string {
  if (state.oauth) return 'waiting for browser sign-in  esc cancel';
  if (state.running) return `running ${commandLine(state.running)}…`;
  if (tooSmall(state.size)) return 'q quit';
  const focus = state.focus;
  switch (focus.at) {
    case 'sign-in-before-launch':
      return '↵ open browser  esc back';
    case 'help':
      return 'esc close  ? close';
    case 'filter':
      return state.filter ? 'type to filter  ↓ rows  esc clear' : 'type to filter  ↓ rows  esc back';
    case 'add-provider':
      return 'type to filter  ↑↓ move  ↵ connect  esc close';
    case 'textbox':
      return focus.purpose === 'key'
        ? 'paste key  ↵ save  ctrl+k keychain  esc back'
        : 'Keychain service name  ↵ use  ctrl+k paste key  esc back';
    case 'pick-tier':
      return '←→ choose  ↵ pick model  esc back';
    case 'dropdown':
      return pickerHints(focus, Boolean(pickerView(tierOptions(state, focus.row, focus.account), state.data.providers, focus).active?.gateway), state.data.saved.standard || state.pendingTiers[focus.row === 'standard' ? 'frontier' : 'standard'] ? 'save' : 'choose');
    case 'confirm':
      return '←→ choose  ↵ confirm  esc cancel';
    case 'confirm-account':
      return `←→ choose  ↵ confirm  esc ${focus.action === 'remove' ? 'keep the key' : 'stay signed in'}`;
    case 'report-tab':
      return '←→ tabs  ↓ range  ? help  q quit';
    case 'range':
      return lastReportTop(state) > 0
        ? '←→ range  ↑ tabs  ↓ report  ? help  q quit'
        : '←→ range  ↑ tabs  esc agent  ? help  q quit';
    case 'report':
      return '↑↓ scroll  ←→ tabs  esc back  ? help  q quit';
    case 'add-button':
      return '↵ add provider  a add provider  / filter  ←→ tabs  q quit';
    case 'action':
      return '←→ choose  ↵ run  m model  esc back  ? help';
    case 'row': {
      if (state.tab === 'providers') {
        const ready = state.data.providers.some((p) => p.name === focus.value && p.state.ready);
        return ready
          ? '↑↓ move  ↵ actions  / filter  a add  m model  ←→ tabs  q quit'
          : '↑↓ move  ↵ connect  / filter  a add  ←→ tabs  ? help  q quit';
      }
      if (state.tab === 'settings') {
        if (focus.value === 'sensitivity') return '↑↓ move  ↵ cycle  ←→ tabs  esc agent  q quit';
        if (focus.value === 'log') return '↑↓ move  space toggle  ←→ tabs  esc agent  q quit';
        if (focus.value === CHECKBOX_ROW) {
          const hint = rowValue(state, CHECKBOX_ROW) === 'on' || canTurnOnImproveAiModel(state) ? 'space toggle' : 'phantom sign-in needed';
          return `↑↓ move  ${hint}  ←→ tabs  esc agent  q quit`;
        }
        if (!state.data.providers.some((provider) => provider.state.ready)) {
          const own = MODEL_ROWS.includes(focus.value as ModelTierRow) ? providerNeedingConnection(state, focus.value as ModelTierRow) : undefined;
          return `↑↓ move  ↵ ${own ? `connect ${own.label}` : 'add provider'}  ←→ tabs  esc agent  q quit`;
        }
        return '↑↓ move  ↵ pick model  ←→ tabs  esc agent  q quit';
      }
      if (focus.value === 'setup-cta') return '↑↓ move  ↵ set up  ←→ tabs  ? help  q quit';
      const agent = state.data.agents.find((a) => a.agent === focus.value);
      if (!agent?.installed) return '↑↓ move  not installed  ←→ tabs  ? help  q quit';
      if (!state.data.configured) return '↑↓ move  ↵ set up  ←→ tabs  ? help  q quit';
      if (!state.data.phantomKeyFound) return '↑↓ move  ↵ sign in to start  ←→ tabs  ? help  q quit';
      return '↑↓ move  ↵ start  1-4 start  ←→ tabs  ? help  q quit';
    }
  }
}
