import { TIER_ROW_NAMES, type ModelOptions, type WorkspaceData } from './data.mts';
import { tooSmall, type Size } from './layout.mts';
import { pickerView, tierOptions } from './picker.mts';
import { shown } from '../local/redact.mts';
import { TABS } from './tabs.tsx';
import {
  MODEL_ROWS,
  NONE,
  SETTINGS_ROWS,
  TAB_ORDER,
  isKey,
  isText,
  type CommandResult,
  type Help,
  type KeyPress,
  type ModelTierRow,
  type Shared,
  type Step,
  type Tab,
  type TabFocus,
  type TabState,
  type TransientStatus,
  type WorkspaceState,
} from './state.mts';

export const commandLine = (argv: string[]) => ['phantom', ...argv].map(shown).join(' ');

const RESULT_DETAIL_LINES = 8;

const SETTING_SAVED_NAMES: Record<string, string> = {
  ...TIER_ROW_NAMES,
  log: 'Local request log',
};

/** The settings rows a `phantom settings` command line saves. */
const rowsSavedBy = (argv: string[]): string[] => (argv[0] === 'settings' ? SETTINGS_ROWS.filter((row) => argv.includes(`--${row}`)) : []);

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
  const saved = result.code === 0 ? rowsSavedBy(result.argv) : [];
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

/** A tab opened afresh, at its first focus. */
function opened<T extends Tab>(state: Shared, tab: T): TabState<T> {
  return { ...state, tab, focus: TABS[tab].firstFocus(state) };
}

function switchTab(state: WorkspaceState, to: Tab): Step {
  return { state: to === state.tab ? state : opened(state, to), effect: NONE };
}

function nextTab(state: WorkspaceState, by: -1 | 1): Step {
  const index = TAB_ORDER.indexOf(state.tab);
  return switchTab(state, TAB_ORDER[(index + by + TAB_ORDER.length) % TAB_ORDER.length]);
}

export function startState(data: WorkspaceData, size: Size, initialTab: Tab = 'agent'): WorkspaceState {
  const shared: Shared = {
    data,
    size,
    providerFilter: '',
    pendingTiers: {},
    models: { status: 'idle' },
    usageDays: '1',
    activity: { kind: 'idle' },
    transientStatus: null,
    result: null,
  };
  return opened(shared, initialTab);
}

/**
 * The open tab's logic bound to its state and focus. TypeScript checks here that the focus belongs to
 * the tab; the callers below hold one of the four tabs and get the same type back.
 */
function focusedTab<T extends Tab>(state: TabState<T>, focus: TabFocus[T]) {
  const tab = TABS[state.tab];
  return {
    keyShare: tab.keyShare(focus),
    onKey: (press: KeyPress): Step => tab.onKey(state, focus, press),
    onEscape: (): Step | null => tab.onEscape(state, focus),
    hint: (): string => tab.hint(state, focus),
    refitted: (): TabState<T> => ({ ...state, focus: tab.refit(state, focus) }),
    withHelp: (): TabState<T> => ({ ...state, focus: { at: 'help', backTo: focus } }),
  };
}

const helpClosed = <T extends Tab>(state: TabState<T>, help: Help<TabFocus[T]>): TabState<T> => ({ ...state, focus: help.backTo });

export function step(state: WorkspaceState, press: KeyPress): Step {
  if (isKey(press, 'ctrl-c')) return { state, effect: { type: 'exit', code: 130 } };
  if (state.activity.kind === 'signing-in') return { state, effect: isKey(press, 'escape') ? { type: 'cancel-oauth' } : NONE };
  if (state.activity.kind === 'running') return { state, effect: NONE };
  const fresh: WorkspaceState = { ...state, result: null, transientStatus: null };
  if (tooSmall(state.size)) return { state: fresh, effect: isKey(press, 'escape') || isText(press, 'q') ? { type: 'exit', code: 0 } : NONE };
  const focus = fresh.focus;
  if (focus.at === 'help') return { state: isKey(press, 'escape') || isText(press, '?') ? helpClosed(fresh, focus) : fresh, effect: NONE };
  const tab = focusedTab(fresh, focus);
  if (tab.keyShare === 'dialog') return tab.onKey(press);
  if (isText(press, 'q')) return { state: fresh, effect: { type: 'exit', code: 0 } };
  if (isText(press, 'r')) return { state: fresh, effect: { type: 'reload' } };
  if (isText(press, '?')) return { state: tab.withHelp(), effect: NONE };
  if (tab.keyShare === 'list' && isKey(press, 'left', 'right')) return nextTab(fresh, isKey(press, 'left') ? -1 : 1);
  if (isKey(press, 'tab')) return nextTab(fresh, 1);
  if (isKey(press, 'shift-tab')) return nextTab(fresh, -1);
  if (isKey(press, 'escape')) return tab.onEscape() ?? switchTab(fresh, 'agent');
  return tab.onKey(press);
}

/** The focus to keep once the data or the window size changed; the help keeps the focus it gives back. */
function refitted(state: WorkspaceState): WorkspaceState {
  const focus = state.focus;
  return focus.at === 'help' ? state : focusedTab(state, focus).refitted();
}

export const withData = (state: WorkspaceState, data: WorkspaceData): WorkspaceState => refitted({ ...state, data });

export const resized = (state: WorkspaceState, size: Size): WorkspaceState => refitted({ ...state, size });

export function oauthStarted(state: WorkspaceState, info: { url?: string; code?: string }): WorkspaceState {
  if (state.activity.kind !== 'signing-in') return state;
  return { ...state, activity: { ...state.activity, ...info } };
}

export function commandDone(state: WorkspaceState, data: WorkspaceData, result: CommandResult): WorkspaceState {
  const addingProvider = state.activity.kind === 'idle' ? null : state.activity.addingProvider;
  const clearedPending = result.code === 0 && data.saved.standard ? {} : state.pendingTiers;
  const saved = result.code === 0 ? rowsSavedBy(result.argv) : [];
  const headline = resultText(result).headline.replace(/\.$/, '');
  const names = state.tab === 'agent' && saved.length === 2 ? 'both defaults' : inWords(saved.map((row) => SETTING_SAVED_NAMES[row] ?? row));
  const shortStatus = saved.length ? `Saved ${names}` : headline.length <= 28 ? headline : 'Done';
  const unlisted = result.code === 0 ? unlistedTiers(state.models, result.argv) : [];
  const transientStatus: TransientStatus | null =
    result.code !== 0 || (state.tab === 'agent' && !saved.length)
      ? null
      : unlisted.length
        ? { text: `! Saved, ${unlisted.map((row) => TIER_ROW_NAMES[row]).join(' and ')} model not in list`, tone: 'warn' }
        : { text: `✓ ${shortStatus}`, tone: 'good' };
  const next = withData({ ...state, pendingTiers: clearedPending, activity: { kind: 'idle' }, result, transientStatus, models: { status: 'idle' } }, data);
  if (result.code === 0 && !state.data.configured && data.configured && state.preferredAgent && state.focus.at !== 'tier') return switchTab(next, 'agent').state;
  const addedFirstProvider = state.tab === 'providers' && state.preferredAgent && !data.configured
    && !state.data.providers.some((provider) => provider.state.ready) && data.providers.some((provider) => provider.state.ready);
  if (result.code === 0 && addedFirstProvider) return switchTab(next, data.recommended ? 'agent' : 'settings').state;
  const added = result.code === 0 && addingProvider ? data.providers.find((p) => p.name === addingProvider && p.state.ready) : undefined;
  return added ? { ...next, tab: 'providers', focus: { at: 'pick-tier', account: added.name, label: added.label, choice: 'standard' } } : next;
}

export function effectFailed(state: WorkspaceState, err: unknown): WorkspaceState {
  return {
    ...state,
    activity: { kind: 'idle' },
    transientStatus: null,
    models: state.models.status === 'loading' ? { status: 'idle' } : state.models,
    result: { argv: state.activity.kind === 'running' ? state.activity.argv : [], code: 1, output: err instanceof Error ? err.message : String(err) },
  };
}

export function oauthCancelled(state: WorkspaceState): WorkspaceState {
  const cancelled: WorkspaceState = { ...state, activity: { kind: 'idle' }, transientStatus: { text: 'Sign-in cancelled', tone: 'warn' } };
  if (state.activity.kind !== 'signing-in') return opened(cancelled, cancelled.tab);
  return { ...cancelled, tab: 'providers', focus: { at: 'provider', account: state.activity.account } };
}

export function withModels(state: WorkspaceState, models: ModelOptions): WorkspaceState {
  const next = { ...state, models };
  if (next.tab !== 'settings' || next.focus.at !== 'model-picker' || next.focus.option || models.status !== 'ready') return next;
  const options = tierOptions(next, next.focus.row, next.focus.account);
  return { ...next, focus: { ...next.focus, option: pickerView(options, next.data.providers, next.focus).selected } };
}

export function hintText(state: WorkspaceState): string {
  if (state.activity.kind === 'signing-in') return 'waiting for browser sign-in  esc cancel';
  if (state.activity.kind === 'running') return `running ${commandLine(state.activity.argv)}…`;
  if (tooSmall(state.size)) return 'q quit';
  const focus = state.focus;
  return focus.at === 'help' ? 'esc close  ? close' : focusedTab(state, focus).hint();
}
