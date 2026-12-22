import type { ConnectionReview } from '../bridge/connection.mts';
import type { Agent } from '../agents/command.mts';
import type { ConnectableProvider, ModelOptions, UsageDays, WorkspaceData } from './data.mts';
import type { Size } from './layout.mts';
import type { PickerFocus } from './picker.mts';

export const TAB_ORDER = ['agent', 'report', 'providers', 'settings'] as const;
export type Tab = (typeof TAB_ORDER)[number];

export const SETTINGS_ROWS = ['standard', 'frontier', 'sensitivity', 'log', 'improve-ai-model'] as const;
export type SettingsRow = (typeof SETTINGS_ROWS)[number];
export type ModelTierRow = 'standard' | 'frontier';
export const MODEL_ROWS: readonly ModelTierRow[] = ['standard', 'frontier'];

export type NamedKey = 'up' | 'down' | 'left' | 'right' | 'enter' | 'escape' | 'backspace' | 'tab' | 'shift-tab' | 'ctrl-c' | 'ctrl-s' | 'ctrl-k';
export type KeyPress = { key: NamedKey } | { text: string };

export type AccountAction = 'connect' | 'keychain' | 'remove' | 'sign-in' | 'sign-out';

/** The highlighted button of a two-button dialog: cancel leaves things as they are, confirm goes ahead. */
export type DialogButton = 'cancel' | 'confirm';

export type ModelPickerFocus = PickerFocus & { at: 'model-picker'; row: ModelTierRow };

type AgentHomeFocus = ({ at: 'agent'; agent: Agent } | { at: 'set-up' } | { at: 'tier'; row: ModelTierRow }) & { sessionTop?: number };

export type AgentFocus = AgentHomeFocus
  | ModelPickerFocus
  | { at: 'session'; sessionId: string; backTo: AgentHomeFocus }
  | { at: 'direct'; agent: Agent; highlighted: DialogButton }
  | { at: 'review-connection'; review: ConnectionReview; highlighted: DialogButton };

/**
 * Where a key being typed goes once saved: to a provider already in the list, or to one being added
 * from the catalog, which Esc returns to with the catalog search and the list filter as they were.
 */
export type KeyEntryOrigin = { from: 'provider' } | { from: 'catalog'; provider: ConnectableProvider; catalogFilter: string; listFilter: string };

export type ProvidersFocus =
  | { at: 'provider'; account: string }
  | { at: 'add-button' }
  | { at: 'filter' }
  | { at: 'add-provider'; option: string | null; filter: string; listFilter: string }
  | { at: 'action'; account: string; action: AccountAction }
  | { at: 'key-entry'; account: string; purpose: 'key' | 'keychain'; text: string; origin: KeyEntryOrigin }
  | { at: 'pick-tier'; account: string; label: string; choice: ModelTierRow | 'done' }
  | { at: 'confirm-account'; account: string; action: 'remove' | 'sign-out'; highlighted: DialogButton };

export type SettingsFocus = { at: 'setting'; row: SettingsRow } | ModelPickerFocus | { at: 'consent'; highlighted: DialogButton };

export type LiveFocus = { at: 'live'; sessionId?: string; worker?: string; collapsed: string[] };
export type ReportFocus = LiveFocus | { at: 'tab-bar' } | { at: 'range' } | { at: 'lines'; top: number };

export type TabFocus = { agent: AgentFocus; providers: ProvidersFocus; settings: SettingsFocus; report: ReportFocus };

/** The keyboard help over a tab, and the focus it gives back when it closes. */
export type Help<F> = { at: 'help'; backTo: F };

/** A tab and a focus that belongs to it: the providers tab never holds a Settings row. */
export type ScreenOf<T extends Tab> = { [K in T]: { tab: K; focus: TabFocus[K] | Help<TabFocus[K]> } }[T];

/** What runs while every key but Esc (and ctrl+c) waits: a phantom command, or a browser sign-in. */
export type Activity =
  | { kind: 'idle' }
  | { kind: 'running'; argv: string[]; addingProvider: string | null }
  | { kind: 'signing-in'; account: string; label: string; url?: string; code?: string; addingProvider: string | null };

export type CommandResult = { argv: string[]; code: number; output: string };

export type TransientStatus = { text: string; tone: 'good' | 'warn' };

/** Everything the tabs share, whichever tab is open. */
export type Shared = {
  data: WorkspaceData;
  size: Size;
  providerFilter: string;
  preferredAgent?: Agent;
  pendingTiers: Partial<Record<ModelTierRow, string>>;
  models: ModelOptions;
  usageDays: UsageDays;
  activity: Activity;
  transientStatus: TransientStatus | null;
  result: CommandResult | null;
};

export type TabState<T extends Tab> = Shared & ScreenOf<T>;
export type WorkspaceState = TabState<Tab>;

export type Effect =
  | { type: 'none' }
  | { type: 'run'; argv: string[] }
  | { type: 'run-with-input'; argv: string[]; input: string }
  | { type: 'start-oauth'; account: string; label: string }
  | { type: 'cancel-oauth' }
  | { type: 'review-connection'; agent: Agent }
  | { type: 'approve-and-start'; review: ConnectionReview }
  | { type: 'start-folder-agent'; agent: Agent; direct?: boolean }
  | { type: 'load-models' }
  | { type: 'reload' }
  | { type: 'exit'; code: number };

export type Step = { state: WorkspaceState; effect: Effect };

export const NONE: Effect = { type: 'none' };

/**
 * Which keys a focus leaves to the workspace. A dialog takes every key. Choices keep ← → to move
 * between their buttons and leave q, r, ?, Tab and Esc to the workspace. A list leaves it ← → too,
 * which switch tabs.
 */
export type KeyShare = 'dialog' | 'choices' | 'list';

/** How one tab behaves; tabs.tsx adds its name and its view. */
export type TabLogic<T extends Tab> = {
  /** Where the tab opens. */
  firstFocus: (state: Shared) => TabFocus[T];
  /** The focus to keep once the data or the window size changed under it. */
  refit: (state: TabState<T>, focus: TabFocus[T]) => TabFocus[T];
  keyShare: (focus: TabFocus[T]) => KeyShare;
  /** Esc on a list or on choices; null goes back to the Agent tab. */
  onEscape: (state: TabState<T>, focus: TabFocus[T]) => Step | null;
  /** Every key the workspace leaves to the focus. */
  onKey: (state: TabState<T>, focus: TabFocus[T], press: KeyPress) => Step;
  /** The key hints on the bottom line. */
  hint: (state: TabState<T>, focus: TabFocus[T]) => string;
};

export const isKey = (press: KeyPress, ...names: NamedKey[]) => 'key' in press && names.includes(press.key);
export const isText = (press: KeyPress, text: string) => 'text' in press && press.text === text;

/** What a key press adds to a text field: typed or pasted text without control characters. */
export const typed = (press: KeyPress) => ('text' in press ? press.text.replace(/[\x00-\x1f\x7f]/g, '') : '');

/** A command that every key but Esc waits for. `addingProvider` names a provider added from the catalog. */
export const running = (state: WorkspaceState, argv: string[], effect: Effect, addingProvider: string | null = null): Step => ({
  state: { ...state, activity: { kind: 'running', argv, addingProvider } },
  effect,
});
