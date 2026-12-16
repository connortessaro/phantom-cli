// docs: The settings workspace's state and its one reducer, `step(state, key)`, which returns the next state and the one effect to carry out: run a `phantom` command (with input text for `key set --stdin`, or with the terminal handed back for `chatgpt login` and `login`), start an agent phantom routes (Enter on one it only found does nothing), load the Routing tab's models, read the files again, or leave with an exit code. The tab (Home, Accounts, Routing, Agents or Usage), the focus (tab bar, a row, the Accounts filter, which / on an Accounts row moves to, a button, an open dropdown with the Phantom AI scope its model list is on (workspace/scope.mts), the key field, a confirm, or the Usage report scrolled to a line), the Routing changes not yet saved (Save, or Ctrl+S from a row, a dropdown or the buttons; Enter or Space ticks the Improve AI model checkbox, which does nothing while there is no Phantom key to turn it on with, and Save asks once more before turning it on) and the running command all live here; the Ink screens only draw it. `accountActions` are the buttons an account offers: no Remove key for a key read from an environment variable. `hintText` is the key line for the focus, `commandLine` shows a command with any key typed as a name masked, and `resultText` picks the result box's headline: after a Save, the rows it saved ("Saved Standard and Sensitivity."); otherwise the plain-words outcome the command printed (the first line of its last paragraph, or of an error)
import { matching } from '../core/pick.mts';
import type { Agent } from '../agents/command.mts';
import { isRoutedAgent } from '../agents/found.mts';
import { CHECKBOX_ROW, TIER_ROWS, TIER_ROW_NAMES, USAGE_DAYS, reportLines, sensitivityOptions, typedTarget, type DropdownRow, type ModelOptions, type Option, type TierRow, type UsageDays, type WorkspaceData } from './data.mts';
import { FIRST_SCOPE, hasScopes, highlightedIn, inScope, neighbor, type Scope } from './scope.mts';
import type { Provider } from '../cli/accounts.mts';
import { CHATGPT_PLAN, PHANTOM_AI } from '../local/accounts.mts';
import { shown } from '../local/keys.mts';

export const TABS = ['home', 'accounts', 'routing', 'agents', 'usage'] as const;
export type Tab = (typeof TABS)[number];

export type NamedKey = 'up' | 'down' | 'left' | 'right' | 'enter' | 'escape' | 'backspace' | 'tab' | 'shift-tab' | 'ctrl-c' | 'ctrl-s';
export type KeyPress = { key: NamedKey } | { text: string };

export type AccountAction = 'connect' | 'keychain' | 'remove' | 'sign-in' | 'sign-out' | 'use-free';

type Ask = { leaveTo: Tab } | { improveAiModel: true };

export type Focus =
  | { at: 'tabs' }
  | { at: 'filter' }
  | { at: 'row'; value: string }
  | { at: 'action'; account: string; action: AccountAction }
  | { at: 'textbox'; account: string; purpose: 'key' | 'keychain'; text: string }
  | { at: 'dropdown'; row: DropdownRow; option: string | null; filter: string; scope: Scope }
  | { at: 'button'; button: 'save' | 'discard' }
  | { at: 'confirm'; ask: Ask; yes: boolean }
  | { at: 'report'; top: number };

export type Size = { columns: number; rows: number };

export type CommandResult = { argv: string[]; code: number; output: string };

export type WorkspaceState = {
  data: WorkspaceData;
  size: Size;
  tab: Tab;
  focus: Focus;
  filter: string;
  edits: Partial<Record<TierRow, string>>;
  models: ModelOptions;
  usageDays: UsageDays;
  running: string[] | null;
  result: CommandResult | null;
};

export type Effect =
  | { type: 'none' }
  | { type: 'run'; argv: string[] }
  | { type: 'run-with-input'; argv: string[]; input: string }
  | { type: 'hand-back'; argv: string[] }
  | { type: 'start-agent'; agent: Agent }
  | { type: 'load-models' }
  | { type: 'reload' }
  | { type: 'exit'; code: number };

type Step = { state: WorkspaceState; effect: Effect };

const NONE: Effect = { type: 'none' };
const MODEL_ROWS: readonly TierRow[] = ['standard', 'frontier'];

export const tooSmall = (size: Size) => size.columns < 60 || size.rows < 16;

export const commandLine = (argv: string[]) => ['phantom', ...argv].map(shown).join(' ');

const RESULT_DETAIL_LINES = 8;

const savedRows = (argv: string[]): TierRow[] => (argv[0] === 'settings' ? TIER_ROWS.filter((row) => argv.includes(`--${row}`)) : []);

function inWords(names: string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

export function resultText(result: CommandResult): { headline: string; details: string[] } {
  const paragraphs = paragraphsOutcomeFirst(result);
  const saved = result.code === 0 ? savedRows(result.argv) : [];
  if (saved.length) {
    const said = paragraphs.flatMap((paragraph, k) => (k === 0 ? paragraph : ['', ...paragraph]));
    return { headline: `Saved ${inWords(saved.map((row) => TIER_ROW_NAMES[row]))}.`, details: said.slice(0, RESULT_DETAIL_LINES) };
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

const LINES_AROUND_REPORT = 9;
const LAST_DAYS = USAGE_DAYS[USAGE_DAYS.length - 1];

export const reportWidth = (size: Size) => size.columns - 4;
export const reportRows = (size: Size) => size.rows - LINES_AROUND_REPORT;
export const usageReport = (state: WorkspaceState) => reportLines(state.data.usage[state.usageDays], reportWidth(state.size));
const lastReportTop = (state: WorkspaceState) => Math.max(0, usageReport(state).length - reportRows(state.size));

export function startState(data: WorkspaceData, size: Size): WorkspaceState {
  return { data, size, tab: 'home', focus: { at: 'tabs' }, filter: '', edits: {}, models: { status: 'idle' }, usageDays: '1', running: null, result: null };
}

const isKey = (press: KeyPress, ...names: NamedKey[]) => 'key' in press && names.includes(press.key);
const typed = (press: KeyPress) => ('text' in press ? press.text.replace(/[\x00-\x1f\x7f]/g, '') : '');

export function visibleAccounts(state: WorkspaceState): Provider[] {
  const needle = state.filter.trim().toLowerCase();
  if (!needle) return state.data.providers;
  return state.data.providers.filter((p) => [p.name, p.kind, p.state.word, p.from ?? ''].some((field) => field.toLowerCase().includes(needle)));
}

export function accountActions(provider: Provider): AccountAction[] {
  if (provider.kind === CHATGPT_PLAN.provider) return provider.from === null ? ['sign-in'] : ['sign-out'];
  if (provider.kind === PHANTOM_AI.provider) return !provider.hasKey ? ['sign-in'] : provider.state.ready ? ['use-free', 'sign-out'] : ['sign-out'];
  return provider.source === null || provider.source.from === 'env' ? ['connect', 'keychain'] : ['connect', 'keychain', 'remove'];
}

export const rowValue = (state: WorkspaceState, row: TierRow) => state.edits[row] ?? state.data.saved[row];

export const changedRows = (state: WorkspaceState): TierRow[] => TIER_ROWS.filter((row) => state.edits[row] !== undefined && state.edits[row] !== state.data.saved[row]);

function rowsToSave(state: WorkspaceState): TierRow[] {
  const changed = changedRows(state);
  if (state.data.saved.standard || !changed.some((row) => MODEL_ROWS.includes(row))) return changed;
  return TIER_ROWS.filter((row) => changed.includes(row) || (MODEL_ROWS.includes(row) && rowValue(state, row)));
}

export const saveArgv = (state: WorkspaceState): string[] => ['settings', ...rowsToSave(state).flatMap((row) => [`--${row}`, rowValue(state, row)])];

export const modelPool = (state: WorkspaceState): Option[] => (state.models.status === 'ready' ? state.models.options : []);

export const hasScopesOn = (state: WorkspaceState, row: TierRow): boolean => MODEL_ROWS.includes(row) && hasScopes(modelPool(state));

export function tierOptions(state: WorkspaceState, row: DropdownRow, filter = '', scope: Scope = FIRST_SCOPE): Option[] {
  if (!MODEL_ROWS.includes(row)) return matching(sensitivityOptions(), filter);
  const loaded = modelPool(state);
  const current = rowValue(state, row);
  const missing = current && !loaded.some((o) => o.value === current) ? [{ value: current, label: current.slice(current.indexOf(':') + 1), hint: 'set now' }] : [];
  return matching([...missing, ...loaded].filter((o) => inScope(o, scope)), filter);
}

function rowsOf(state: WorkspaceState): string[] {
  if (state.data.problem && state.tab !== 'usage' && state.tab !== 'agents') return [];
  switch (state.tab) {
    case 'home':
      return [];
    case 'accounts':
      return visibleAccounts(state).map((p) => p.name);
    case 'routing':
      return [...TIER_ROWS];
    case 'agents':
      return state.data.agents.map((a) => a.agent);
    case 'usage':
      return [...USAGE_DAYS];
  }
}

const at = (state: WorkspaceState, focus: Focus): Step => ({ state: { ...state, focus }, effect: NONE });
const run = (state: WorkspaceState, argv: string[], effect: Effect): Step => ({ state: { ...state, running: argv }, effect });

function firstFocus(state: WorkspaceState): Focus {
  if (state.tab === 'accounts' && !state.data.problem) return { at: 'filter' };
  if (state.tab === 'usage') return { at: 'row', value: state.usageDays };
  const rows = rowsOf(state);
  return rows.length ? { at: 'row', value: rows[0] } : { at: 'tabs' };
}

function leaveTab(state: WorkspaceState, to: Tab): Step {
  if (to === state.tab) return at(state, { at: 'tabs' });
  if (state.tab === 'routing' && changedRows(state).length) return at(state, { at: 'confirm', ask: { leaveTo: to }, yes: false });
  return { state: { ...state, tab: to, focus: { at: 'tabs' } }, effect: NONE };
}

function nextTab(state: WorkspaceState, by: -1 | 1): Step {
  const index = TABS.indexOf(state.tab);
  return leaveTab(state, TABS[(index + by + TABS.length) % TABS.length]);
}

function onTabs(state: WorkspaceState, press: KeyPress): Step {
  if (isKey(press, 'left', 'shift-tab')) return nextTab(state, -1);
  if (isKey(press, 'right', 'tab')) return nextTab(state, 1);
  if (isKey(press, 'down', 'enter')) return at(state, firstFocus(state));
  if (isKey(press, 'escape')) return state.tab === 'home' ? { state, effect: { type: 'exit', code: 0 } } : leaveTab(state, 'home');
  return { state, effect: NONE };
}

function onRow(state: WorkspaceState, value: string, press: KeyPress): Step {
  const rows = rowsOf(state);
  const index = rows.indexOf(value);
  if (isKey(press, 'left')) return nextTab(state, -1);
  if (isKey(press, 'right')) return nextTab(state, 1);
  if (isKey(press, 'escape')) return at(state, { at: 'tabs' });
  if (state.tab === 'accounts' && 'text' in press && press.text === '/') return at(state, { at: 'filter' });
  if (isKey(press, 'up', 'shift-tab')) {
    if (index > 0) return at(state, { at: 'row', value: rows[index - 1] });
    return at(state, state.tab === 'accounts' ? { at: 'filter' } : { at: 'tabs' });
  }
  if (isKey(press, 'down', 'tab')) {
    if (index < rows.length - 1) return at(state, { at: 'row', value: rows[index + 1] });
    if (state.tab === 'routing' && changedRows(state).length) return at(state, { at: 'button', button: 'save' });
    if (state.tab === 'usage' && lastReportTop(state) > 0) return at(state, { at: 'report', top: 0 });
    return { state, effect: NONE };
  }
  const pressesCheckbox = state.tab === 'routing' && value === CHECKBOX_ROW && (isKey(press, 'enter') || ('text' in press && press.text === ' '));
  if (pressesCheckbox) return toggleCheckbox(state);
  if (!isKey(press, 'enter')) return { state, effect: NONE };
  if (state.tab === 'usage') return { state: { ...state, usageDays: value as UsageDays }, effect: NONE };
  if (state.tab === 'agents') {
    const agent = state.data.agents.find((a) => a.agent === value);
    if (agent?.installed && agent.starts && agent.routesHere && isRoutedAgent(agent.agent)) return { state, effect: { type: 'start-agent', agent: agent.agent } };
    return { state, effect: NONE };
  }
  if (state.tab === 'accounts') {
    const provider = state.data.providers.find((p) => p.name === value)!;
    return at(state, { at: 'action', account: value, action: accountActions(provider)[0] });
  }
  const row = value as DropdownRow;
  const opened = { ...state, focus: { at: 'dropdown', row, option: rowValue(state, row), filter: '', scope: FIRST_SCOPE } as Focus };
  if (MODEL_ROWS.includes(row) && state.models.status === 'idle') return { state: { ...opened, models: { status: 'loading' } }, effect: { type: 'load-models' } };
  return { state: opened, effect: NONE };
}

export const canTurnOnImproveAiModel = (state: WorkspaceState) => state.data.phantomKeyFound;

function toggleCheckbox(state: WorkspaceState): Step {
  const turningOn = rowValue(state, CHECKBOX_ROW) === 'off';
  if (turningOn && !canTurnOnImproveAiModel(state)) return { state, effect: NONE };
  return choose(state, CHECKBOX_ROW, turningOn ? 'on' : 'off');
}

function choose(state: WorkspaceState, row: TierRow, value: string): Step {
  const edits = { ...state.edits };
  delete edits[row];
  if (value !== state.data.saved[row]) edits[row] = value;
  return { state: { ...state, edits, focus: { at: 'row', value: row } }, effect: NONE };
}

function onDropdown(state: WorkspaceState, focus: Extract<Focus, { at: 'dropdown' }>, press: KeyPress): Step {
  const options = tierOptions(state, focus.row, focus.filter, focus.scope);
  const index = options.findIndex((o) => o.value === focus.option);
  if (isKey(press, 'escape')) return at(state, { at: 'row', value: focus.row });
  if (isKey(press, 'left', 'right')) {
    if (!hasScopesOn(state, focus.row)) return { state, effect: NONE };
    const scope = neighbor(focus.scope, isKey(press, 'left') ? -1 : 1);
    return at(state, { ...focus, scope, option: highlightedIn(tierOptions(state, focus.row, focus.filter, scope), focus.option) });
  }
  if (isKey(press, 'up', 'shift-tab')) return options.length ? at(state, { ...focus, option: options[Math.max(0, index - 1)].value }) : { state, effect: NONE };
  if (isKey(press, 'down', 'tab')) return options.length ? at(state, { ...focus, option: options[Math.min(options.length - 1, index + 1)].value }) : { state, effect: NONE };
  if (isKey(press, 'enter')) {
    if (index !== -1) return choose(state, focus.row, options[index].value);
    const target = MODEL_ROWS.includes(focus.row) && !options.length ? typedTarget(focus.filter.trim(), state.data.providers) : null;
    return target ? choose(state, focus.row, target) : { state, effect: NONE };
  }
  if (!isKey(press, 'backspace') && !('text' in press)) return { state, effect: NONE };
  const filter = isKey(press, 'backspace') ? focus.filter.slice(0, -1) : focus.filter + typed(press);
  return at(state, { ...focus, filter, option: highlightedIn(tierOptions(state, focus.row, filter, focus.scope), focus.option) });
}

function save(state: WorkspaceState): Step {
  const onSave = { ...state, focus: { at: 'button', button: 'save' } as Focus };
  if (state.edits[CHECKBOX_ROW] === 'on' && state.data.saved[CHECKBOX_ROW] === 'off') return at(state, { at: 'confirm', ask: { improveAiModel: true }, yes: false });
  return run(onSave, saveArgv(state), { type: 'run', argv: saveArgv(state) });
}

function onButton(state: WorkspaceState, focus: Extract<Focus, { at: 'button' }>, press: KeyPress): Step {
  if (isKey(press, 'left', 'right', 'tab', 'shift-tab')) return at(state, { at: 'button', button: focus.button === 'save' ? 'discard' : 'save' });
  if (isKey(press, 'up')) return at(state, { at: 'row', value: TIER_ROWS[TIER_ROWS.length - 1] });
  if (isKey(press, 'escape')) return at(state, { at: 'tabs' });
  if (!isKey(press, 'enter')) return { state, effect: NONE };
  if (focus.button === 'discard') return { state: { ...state, edits: {}, focus: { at: 'row', value: TIER_ROWS[0] } }, effect: NONE };
  return save(state);
}

function onConfirm(state: WorkspaceState, focus: Extract<Focus, { at: 'confirm' }>, press: KeyPress): Step {
  if (isKey(press, 'left', 'right', 'tab', 'shift-tab')) return at(state, { ...focus, yes: !focus.yes });
  const yes = isKey(press, 'enter') && focus.yes;
  const no = isKey(press, 'escape') || (isKey(press, 'enter') && !focus.yes);
  if ('leaveTo' in focus.ask) {
    if (yes) return { state: { ...state, edits: {}, tab: focus.ask.leaveTo, focus: { at: 'tabs' } }, effect: NONE };
    return no ? at(state, { at: 'tabs' }) : { state, effect: NONE };
  }
  if (yes) return run({ ...state, focus: { at: 'button', button: 'save' } }, saveArgv(state), { type: 'run', argv: saveArgv(state) });
  return no ? at(state, { at: 'button', button: 'save' }) : { state, effect: NONE };
}

function onFilter(state: WorkspaceState, press: KeyPress): Step {
  const rows = visibleAccounts(state);
  if (isKey(press, 'down', 'tab', 'enter')) return rows.length ? at(state, { at: 'row', value: rows[0].name }) : { state, effect: NONE };
  if (isKey(press, 'up', 'shift-tab', 'escape')) return at(state, { at: 'tabs' });
  if (isKey(press, 'left')) return nextTab(state, -1);
  if (isKey(press, 'right')) return nextTab(state, 1);
  if (isKey(press, 'backspace')) return { state: { ...state, filter: state.filter.slice(0, -1) }, effect: NONE };
  return { state: { ...state, filter: state.filter + typed(press) }, effect: NONE };
}

function onAction(state: WorkspaceState, focus: Extract<Focus, { at: 'action' }>, press: KeyPress): Step {
  const provider = state.data.providers.find((p) => p.name === focus.account)!;
  const actions = accountActions(provider);
  const index = actions.indexOf(focus.action);
  if (isKey(press, 'left', 'shift-tab')) return at(state, { ...focus, action: actions[(index + actions.length - 1) % actions.length] });
  if (isKey(press, 'right', 'tab')) return at(state, { ...focus, action: actions[(index + 1) % actions.length] });
  if (isKey(press, 'escape', 'up')) return at(state, { at: 'row', value: focus.account });
  if (!isKey(press, 'enter')) return { state, effect: NONE };
  const name = focus.account;
  switch (focus.action) {
    case 'connect':
      return at(state, { at: 'textbox', account: name, purpose: 'key', text: '' });
    case 'keychain':
      return at(state, { at: 'textbox', account: name, purpose: 'keychain', text: '' });
    case 'remove':
      return run(state, ['settings', 'key', 'rm', name], { type: 'run', argv: ['settings', 'key', 'rm', name] });
    case 'sign-in': {
      const argv = provider.kind === PHANTOM_AI.provider ? ['login'] : ['settings', 'chatgpt', 'login'];
      return run(state, argv, { type: 'hand-back', argv });
    }
    case 'sign-out': {
      const argv = provider.kind === PHANTOM_AI.provider ? ['logout'] : ['settings', 'chatgpt', 'logout'];
      return run(state, argv, { type: 'run', argv });
    }
    case 'use-free': {
      const target = `${name}:phantom:free`;
      const argv = ['settings', '--standard', target, '--frontier', target];
      return run(state, argv, { type: 'run', argv });
    }
  }
}

function onTextbox(state: WorkspaceState, focus: Extract<Focus, { at: 'textbox' }>, press: KeyPress): Step {
  if (isKey(press, 'escape')) return at(state, { at: 'action', account: focus.account, action: focus.purpose === 'key' ? 'connect' : 'keychain' });
  if (isKey(press, 'backspace')) return at(state, { ...focus, text: focus.text.slice(0, -1) });
  if (!isKey(press, 'enter')) return 'text' in press ? at(state, { ...focus, text: focus.text + typed(press) }) : { state, effect: NONE };
  const text = focus.text.trim();
  if (!text) return { state, effect: NONE };
  const back = { ...state, focus: { at: 'row', value: focus.account } as Focus };
  if (focus.purpose === 'keychain') {
    const argv = ['settings', 'key', 'use-keychain', focus.account, '--service', text];
    return run(back, argv, { type: 'run', argv });
  }
  const argv = ['settings', 'key', 'set', focus.account, '--stdin'];
  return run(back, argv, { type: 'run-with-input', argv, input: text });
}

function onReport(state: WorkspaceState, focus: Extract<Focus, { at: 'report' }>, press: KeyPress): Step {
  if (isKey(press, 'left')) return nextTab(state, -1);
  if (isKey(press, 'right')) return nextTab(state, 1);
  if (isKey(press, 'escape')) return at(state, { at: 'tabs' });
  if (isKey(press, 'up', 'shift-tab')) return at(state, focus.top > 0 ? { at: 'report', top: focus.top - 1 } : { at: 'row', value: LAST_DAYS });
  if (isKey(press, 'down', 'tab')) return at(state, { at: 'report', top: Math.min(lastReportTop(state), focus.top + 1) });
  return { state, effect: NONE };
}

export function step(state: WorkspaceState, press: KeyPress): Step {
  if (isKey(press, 'ctrl-c')) return { state, effect: { type: 'exit', code: 130 } };
  if (state.running) return { state, effect: NONE };
  const fresh = { ...state, result: null };
  if (tooSmall(state.size)) return isKey(press, 'escape') ? { state: fresh, effect: { type: 'exit', code: 0 } } : { state: fresh, effect: NONE };
  const focus = state.focus;
  const reloads = 'text' in press && press.text === 'r' && (focus.at === 'tabs' || focus.at === 'row' || focus.at === 'action' || focus.at === 'button' || focus.at === 'report');
  if (reloads) return { state: fresh, effect: { type: 'reload' } };
  const saves = isKey(press, 'ctrl-s') && state.tab === 'routing' && changedRows(state).length > 0 && (focus.at === 'row' || focus.at === 'dropdown' || focus.at === 'button');
  if (saves) return save(fresh);
  switch (focus.at) {
    case 'tabs':
      return onTabs(fresh, press);
    case 'row':
      return onRow(fresh, focus.value, press);
    case 'filter':
      return onFilter(fresh, press);
    case 'action':
      return onAction(fresh, focus, press);
    case 'textbox':
      return onTextbox(fresh, focus, press);
    case 'dropdown':
      return onDropdown(fresh, focus, press);
    case 'button':
      return onButton(fresh, focus, press);
    case 'confirm':
      return onConfirm(fresh, focus, press);
    case 'report':
      return onReport(fresh, focus, press);
  }
}

function focusThatFits(state: WorkspaceState): Focus {
  const focus = state.focus;
  const rows = rowsOf(state);
  if (focus.at === 'row' && !rows.includes(focus.value)) return rows.length ? { at: 'row', value: rows[0] } : { at: 'tabs' };
  if ((focus.at === 'action' || focus.at === 'textbox') && !state.data.providers.some((p) => p.name === focus.account)) return { at: 'tabs' };
  if (focus.at === 'action') {
    const provider = state.data.providers.find((p) => p.name === focus.account)!;
    const actions = accountActions(provider);
    if (!actions.includes(focus.action)) return { at: 'action', account: focus.account, action: actions[0] };
  }
  if (focus.at === 'button' && !changedRows(state).length) return { at: 'row', value: TIER_ROWS[TIER_ROWS.length - 1] };
  if (focus.at === 'report') {
    const last = lastReportTop(state);
    return last > 0 ? { at: 'report', top: Math.min(focus.top, last) } : { at: 'row', value: LAST_DAYS };
  }
  return focus;
}

export function withData(state: WorkspaceState, data: WorkspaceData): WorkspaceState {
  const edits = Object.fromEntries(Object.entries(state.edits).filter(([row, value]) => data.saved[row as TierRow] !== value));
  const next = { ...state, data, edits };
  return { ...next, focus: focusThatFits(next) };
}

export function commandDone(state: WorkspaceState, data: WorkspaceData, result: CommandResult): WorkspaceState {
  return withData({ ...state, running: null, result, models: { status: 'idle' } }, data);
}

export function effectFailed(state: WorkspaceState, err: unknown): WorkspaceState {
  return { ...state, running: null, models: state.models.status === 'loading' ? { status: 'idle' } : state.models, result: { argv: state.running ?? [], code: 1, output: err instanceof Error ? err.message : String(err) } };
}

export const withModels = (state: WorkspaceState, models: ModelOptions): WorkspaceState => ({ ...state, models });

export function resized(state: WorkspaceState, size: Size): WorkspaceState {
  const next = { ...state, size };
  return { ...next, focus: focusThatFits(next) };
}

export function hintText(state: WorkspaceState): string {
  if (state.running) return `running ${commandLine(state.running)}…`;
  if (tooSmall(state.size)) return 'esc leave';
  const focus = state.focus;
  switch (focus.at) {
    case 'tabs':
      return state.tab === 'home' ? '←→ tabs  ↓ open  r reload  esc leave' : '←→ tabs  ↓ open  r reload  esc home';
    case 'filter':
      return 'type to filter  ↓ rows  ↑ tabs  esc back';
    case 'row': {
      if (state.tab === 'accounts') return '↑↓ move  ↵ actions  ←→ tabs  r reload  esc back';
      if (state.tab === 'routing') {
        const change = focus.value !== CHECKBOX_ROW ? '↵ change' : rowValue(state, CHECKBOX_ROW) === 'on' || canTurnOnImproveAiModel(state) ? 'space toggle' : 'sign in to Phantom AI first';
        return changedRows(state).length ? `↑↓ move  ${change}  ctrl+s save  esc back` : `↑↓ move  ${change}  ←→ tabs  esc back`;
      }
      if (state.tab === 'usage') return '↑↓ move  ↵ show  ←→ tabs  esc back';
      const agent = state.data.agents.find((a) => a.agent === focus.value);
      if (!agent?.installed) return '↑↓ move  not installed  ←→ tabs  esc back';
      if (!agent.starts) return '↑↓ move  listed only  ←→ tabs  esc back';
      if (!agent.routesHere) return state.data.problem ? '↑↓ move  local.json does not read  ←→ tabs  esc back' : '↑↓ move  set up routing first  ←→ tabs  esc back';
      return '↑↓ move  ↵ start  ←→ tabs  esc back';
    }
    case 'action':
      return '←→ choose  ↵ run  esc back';
    case 'textbox':
      return focus.purpose === 'key' ? 'paste or type the key  ↵ save  esc back' : "type the Keychain item's service name  ↵ use  esc back";
    case 'dropdown':
      return hasScopesOn(state, focus.row) ? 'type to filter  ←→ scope  ↑↓ move  ↵ choose  esc close' : 'type to filter  ↑↓ move  ↵ choose  esc close';
    case 'button':
      return '←→ choose  ↵ press  ↑ rows  ctrl+s save  esc back';
    case 'confirm':
      return '←→ choose  ↵ confirm  esc stay';
    case 'report':
      return '↑↓ scroll  ←→ tabs  esc back';
  }
}
