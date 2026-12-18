import { matching } from '../core/pick.mts';
import { ACCOUNT_STATE_WORD, type Provider } from '../cli/accounts.mts';
import { CHATGPT_PLAN } from '../local/accounts.mts';
import type { Option } from './data.mts';
import { highlightedIn, tierOptions } from './picker.mts';
import {
  NONE,
  isKey,
  running,
  typed,
  type AccountAction,
  type KeyPress,
  type ModelTierRow,
  type ProvidersFocus,
  type Shared,
  type Step,
  type TabLogic,
  type TabState,
  type WorkspaceState,
} from './state.mts';

type ProvidersState = TabState<'providers'>;

const at = (state: Shared, focus: ProvidersFocus): Step => ({ state: { ...state, tab: 'providers', focus }, effect: NONE });

/** The providers the list shows: all of them, or those whose name, state or key source holds the filter. */
export function visibleAccounts(state: Shared): Provider[] {
  const needle = state.providerFilter.trim().toLowerCase();
  if (!needle) return state.data.providers;
  return state.data.providers.filter((p) => [p.name, p.label, ACCOUNT_STATE_WORD[p.state.kind], p.from ?? ''].some((field) => field.toLowerCase().includes(needle)));
}

/** The rows ↑↓ move between. While local.json does not read, the tab shows only the problem. */
const providerRows = (state: Shared): string[] => (state.data.problem ? [] : visibleAccounts(state).map((p) => p.name));

export function accountActions(provider: Provider): AccountAction[] {
  if (provider.kind === CHATGPT_PLAN.provider) return provider.from === null ? ['sign-in'] : ['sign-out'];
  return provider.source === null || provider.source.from === 'env' ? ['connect', 'keychain'] : ['connect', 'keychain', 'remove'];
}

/** The catalog's providers to add, each with how it connects and whether it already does. */
export function connectableOptions(state: Shared, filter = ''): Option[] {
  const readyNames = new Set(state.data.providers.filter((p) => p.state.ready).map((p) => p.name));
  const options: Option[] = state.data.connectable.map((c) => {
    const connected = readyNames.has(c.name);
    const kind = c.auth === 'oauth' ? 'OAuth' : 'API key';
    const detail = connected ? (c.auth === 'oauth' ? '✓ signed in' : 'key found') : c.auth === 'oauth' ? 'browser sign-in' : (c.host?.replace(/^https?:\/\//, '') ?? c.provider);
    return { value: c.name, label: c.label, hint: `${c.name} · ${kind} · ${detail}` };
  });
  return matching(options, filter);
}

export function firstFocus(state: Shared): ProvidersFocus {
  if (state.data.problem) return { at: 'add-button' };
  const rows = visibleAccounts(state);
  return rows.length ? { at: 'provider', account: rows[0].name } : { at: 'add-button' };
}

/** The catalog of providers to add, searched for `filter`; Esc gives the list back its own filter. */
export function openAddProvider(state: Shared, filter = ''): Step {
  const options = connectableOptions(state, filter);
  return at(state, { at: 'add-provider', option: options[0]?.value ?? null, filter, listFilter: state.providerFilter });
}

function startSignIn(state: Shared, account: string, label: string, addingProvider: string | null): Step {
  return {
    state: { ...state, tab: 'providers', focus: { at: 'provider', account }, activity: { kind: 'signing-in', account, label, addingProvider } },
    effect: { type: 'start-oauth', account, label },
  };
}

/** Settings' model picker for one provider's models, loading the lists the first time. */
export function openModelPickerFor(state: Shared, account: string, row: ModelTierRow): Step {
  const options = tierOptions(state, row, account);
  const opened: TabState<'settings'> = { ...state, tab: 'settings', focus: { at: 'model-picker', row, option: options[0]?.value ?? null, filter: '', account, column: 'models' } };
  if (state.models.status === 'idle') return { state: { ...opened, models: { status: 'loading' } }, effect: { type: 'load-models' } };
  return { state: opened, effect: NONE };
}

/** Runs a provider's action from any tab; it opens on Providers. Nothing happens for a provider that is gone. */
export function triggerProviderAction(state: WorkspaceState, account: string, action: AccountAction): Step {
  const provider = state.data.providers.find((p) => p.name === account);
  if (!provider) return { state, effect: NONE };
  switch (action) {
    case 'connect':
      return at(state, { at: 'key-entry', account, purpose: 'key', text: '', origin: { from: 'provider' } });
    case 'keychain':
      return at(state, { at: 'key-entry', account, purpose: 'keychain', text: '', origin: { from: 'provider' } });
    case 'remove':
      return at(state, { at: 'confirm-account', account, action: 'remove', highlighted: 'cancel' });
    case 'sign-in':
      return startSignIn(state, account, provider.label, null);
    case 'sign-out':
      return at(state, { at: 'confirm-account', account, action: 'sign-out', highlighted: 'cancel' });
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
}

const HOTKEY_ACTIONS = new Map<string, AccountAction[]>([
  ['c', ['connect', 'sign-in']],
  ['k', ['keychain']],
  ['x', ['remove', 'sign-out']],
]);

type ListFocus = Extract<ProvidersFocus, { at: 'provider' | 'add-button' | 'action' }>;

function onHotkey(state: ProvidersState, focus: ListFocus, press: KeyPress): Step | null {
  if (state.data.problem || !('text' in press)) return null;
  if (press.text === '/') return at(state, { at: 'filter' });
  if (press.text === 'a') return openAddProvider(state);
  if (focus.at === 'add-button') return null;
  const provider = state.data.providers.find((p) => p.name === focus.account);
  if (press.text === 'm' && provider?.state.ready) return at(state, { at: 'pick-tier', account: provider.name, label: provider.label, choice: 'standard' });
  const actions = provider ? accountActions(provider) : [];
  const match = HOTKEY_ACTIONS.get(press.text)?.find((action) => actions.includes(action));
  return match ? triggerProviderAction(state, focus.account, match) : null;
}

function onProviderRow(state: ProvidersState, account: string, press: KeyPress): Step {
  const rows = providerRows(state);
  const index = rows.indexOf(account);
  if (isKey(press, 'up')) return index > 0 ? at(state, { at: 'provider', account: rows[index - 1] }) : { state, effect: NONE };
  if (isKey(press, 'down')) {
    if (index < rows.length - 1) return at(state, { at: 'provider', account: rows[index + 1] });
    return state.data.problem ? { state, effect: NONE } : at(state, { at: 'add-button' });
  }
  if (!isKey(press, 'enter')) return { state, effect: NONE };
  const provider = state.data.providers.find((p) => p.name === account);
  return provider ? at(state, { at: 'action', account, action: accountActions(provider)[0] }) : { state, effect: NONE };
}

function onAddButton(state: ProvidersState, press: KeyPress): Step {
  const rows = visibleAccounts(state);
  if (isKey(press, 'up')) return rows.length ? at(state, { at: 'provider', account: rows[rows.length - 1].name }) : { state, effect: NONE };
  if (isKey(press, 'enter')) return openAddProvider(state);
  return { state, effect: NONE };
}

function onAction(state: ProvidersState, focus: Extract<ProvidersFocus, { at: 'action' }>, press: KeyPress): Step {
  const provider = state.data.providers.find((p) => p.name === focus.account);
  if (!provider) return at(state, firstFocus(state));
  const actions = accountActions(provider);
  const index = actions.indexOf(focus.action);
  if (isKey(press, 'left')) return at(state, { ...focus, action: actions[(index + actions.length - 1) % actions.length] });
  if (isKey(press, 'right')) return at(state, { ...focus, action: actions[(index + 1) % actions.length] });
  if (isKey(press, 'up', 'escape')) return at(state, { at: 'provider', account: focus.account });
  if (!isKey(press, 'enter')) return { state, effect: NONE };
  return triggerProviderAction(state, focus.account, focus.action);
}

function onFilter(state: ProvidersState, press: KeyPress): Step {
  const rows = visibleAccounts(state);
  const toList = (): Step => at(state, rows.length ? { at: 'provider', account: rows[0].name } : { at: 'add-button' });
  if (isKey(press, 'escape')) return state.providerFilter ? { state: { ...state, providerFilter: '' }, effect: NONE } : toList();
  if (isKey(press, 'enter')) return rows.length ? toList() : openAddProvider(state, state.providerFilter);
  if (isKey(press, 'down')) return toList();
  if (isKey(press, 'backspace')) return { state: { ...state, providerFilter: state.providerFilter.slice(0, -1) }, effect: NONE };
  if (!('text' in press)) return { state, effect: NONE };
  const filtered = { ...state, providerFilter: state.providerFilter + typed(press) };
  if (!visibleAccounts(filtered).length) return openAddProvider({ ...state, providerFilter: '' }, filtered.providerFilter);
  return { state: filtered, effect: NONE };
}

function onAddProvider(state: ProvidersState, focus: Extract<ProvidersFocus, { at: 'add-provider' }>, press: KeyPress): Step {
  const options = connectableOptions(state, focus.filter);
  const index = options.findIndex((o) => o.value === focus.option);
  if (isKey(press, 'escape')) {
    const restored = { ...state, providerFilter: focus.listFilter };
    const rows = visibleAccounts(restored);
    return at(restored, rows.length ? { at: 'provider', account: rows[0].name } : { at: 'add-button' });
  }
  if (isKey(press, 'up')) return options.length ? at(state, { ...focus, option: options[Math.max(0, index - 1)].value }) : { state, effect: NONE };
  if (isKey(press, 'down')) return options.length ? at(state, { ...focus, option: options[Math.min(options.length - 1, index + 1)].value }) : { state, effect: NONE };
  if (isKey(press, 'enter')) {
    const selected = index !== -1 ? state.data.connectable.find((c) => c.name === options[index].value) : undefined;
    if (!selected) return { state, effect: NONE };
    if (selected.auth === 'oauth') return startSignIn({ ...state, providerFilter: focus.listFilter }, selected.name, selected.label, selected.name);
    return at(state, { at: 'key-entry', account: selected.name, purpose: 'key', text: '', origin: { from: 'catalog', provider: selected, catalogFilter: focus.filter, listFilter: focus.listFilter } });
  }
  if (!isKey(press, 'backspace') && !('text' in press)) return { state, effect: NONE };
  const filter = isKey(press, 'backspace') ? focus.filter.slice(0, -1) : focus.filter + typed(press);
  return at(state, { ...focus, filter, option: highlightedIn(connectableOptions(state, filter), focus.option) });
}

function onKeyEntry(state: ProvidersState, focus: Extract<ProvidersFocus, { at: 'key-entry' }>, press: KeyPress): Step {
  const { origin } = focus;
  if (isKey(press, 'escape')) {
    if (origin.from === 'catalog') return at(state, { at: 'add-provider', option: focus.account, filter: origin.catalogFilter, listFilter: origin.listFilter });
    return at(state, { at: 'provider', account: focus.account });
  }
  if (isKey(press, 'ctrl-k')) return at(state, { ...focus, purpose: focus.purpose === 'key' ? 'keychain' : 'key', text: '' });
  if (isKey(press, 'backspace')) return at(state, { ...focus, text: focus.text.slice(0, -1) });
  if (!isKey(press, 'enter')) {
    if (!('text' in press)) return { state, effect: NONE };
    if (/[\r\n]/.test(press.text.replace(/[\r\n]+$/, ''))) return { state, effect: NONE };
    return at(state, { ...focus, text: focus.text + typed(press) });
  }
  const text = focus.text.trim();
  if (!text) return { state, effect: NONE };
  const adding = origin.from === 'catalog' ? focus.account : null;
  const back: ProvidersState = { ...state, providerFilter: origin.from === 'catalog' ? origin.listFilter : state.providerFilter, focus: { at: 'provider', account: focus.account } };
  if (focus.purpose === 'keychain') {
    const argv = ['settings', 'key', 'use-keychain', focus.account, '--service', text];
    return running(back, argv, { type: 'run', argv }, adding);
  }
  const argv = ['settings', 'key', 'set', focus.account, '--stdin'];
  return running(back, argv, { type: 'run-with-input', argv, input: text }, adding);
}

const PICK_TIER_CHOICES = ['standard', 'frontier', 'done'] as const;

function onPickTier(state: ProvidersState, focus: Extract<ProvidersFocus, { at: 'pick-tier' }>, press: KeyPress): Step {
  const index = PICK_TIER_CHOICES.indexOf(focus.choice);
  if (isKey(press, 'left')) return at(state, { ...focus, choice: PICK_TIER_CHOICES[(index + PICK_TIER_CHOICES.length - 1) % PICK_TIER_CHOICES.length] });
  if (isKey(press, 'right')) return at(state, { ...focus, choice: PICK_TIER_CHOICES[(index + 1) % PICK_TIER_CHOICES.length] });
  if (isKey(press, 'escape')) return at(state, { at: 'provider', account: focus.account });
  if (!isKey(press, 'enter')) return { state, effect: NONE };
  if (focus.choice === 'done') return at(state, { at: 'provider', account: focus.account });
  return openModelPickerFor(state, focus.account, focus.choice);
}

function onConfirmAccount(state: ProvidersState, focus: Extract<ProvidersFocus, { at: 'confirm-account' }>, press: KeyPress): Step {
  if (isKey(press, 'left', 'right')) return at(state, { ...focus, highlighted: focus.highlighted === 'confirm' ? 'cancel' : 'confirm' });
  const back: ProvidersFocus = { at: 'provider', account: focus.account };
  const provider = state.data.providers.find((p) => p.name === focus.account);
  if (isKey(press, 'enter') && focus.highlighted === 'confirm' && provider) {
    const argv = focus.action === 'remove' ? ['settings', 'key', 'rm', focus.account] : ['settings', 'chatgpt', 'logout'];
    return running({ ...state, focus: back }, argv, { type: 'run', argv });
  }
  return isKey(press, 'escape', 'enter') ? at(state, back) : { state, effect: NONE };
}

function refit(state: ProvidersState, focus: ProvidersFocus): ProvidersFocus {
  const known = (account: string) => state.data.providers.some((p) => p.name === account);
  switch (focus.at) {
    case 'provider':
      return providerRows(state).includes(focus.account) ? focus : firstFocus(state);
    case 'action': {
      const provider = state.data.providers.find((p) => p.name === focus.account);
      if (!provider) return firstFocus(state);
      const actions = accountActions(provider);
      return actions.includes(focus.action) ? focus : { ...focus, action: actions[0] };
    }
    case 'key-entry':
      return focus.origin.from === 'catalog' || known(focus.account) ? focus : firstFocus(state);
    case 'pick-tier':
      return known(focus.account) ? focus : firstFocus(state);
    case 'add-button':
    case 'filter':
    case 'add-provider':
    case 'confirm-account':
      return focus;
    default: {
      const unhandled: never = focus;
      return unhandled;
    }
  }
}

function onKey(state: ProvidersState, focus: ProvidersFocus, press: KeyPress): Step {
  switch (focus.at) {
    case 'filter':
      return onFilter(state, press);
    case 'add-provider':
      return onAddProvider(state, focus, press);
    case 'key-entry':
      return onKeyEntry(state, focus, press);
    case 'pick-tier':
      return onPickTier(state, focus, press);
    case 'confirm-account':
      return onConfirmAccount(state, focus, press);
    case 'provider':
      return onHotkey(state, focus, press) ?? onProviderRow(state, focus.account, press);
    case 'add-button':
      return onHotkey(state, focus, press) ?? onAddButton(state, press);
    case 'action':
      return onHotkey(state, focus, press) ?? onAction(state, focus, press);
    default: {
      const unhandled: never = focus;
      return unhandled;
    }
  }
}

function hint(state: ProvidersState, focus: ProvidersFocus): string {
  switch (focus.at) {
    case 'filter':
      return state.providerFilter ? 'type to filter  ↓ rows  esc clear' : 'type to filter  ↓ rows  esc back';
    case 'add-provider':
      return 'type to filter  ↑↓ move  ↵ connect  esc close';
    case 'key-entry':
      return focus.purpose === 'key' ? 'paste key  ↵ save  ctrl+k keychain  esc back' : 'Keychain service name  ↵ use  ctrl+k paste key  esc back';
    case 'pick-tier':
      return '←→ choose  ↵ pick model  esc back';
    case 'confirm-account':
      return `←→ choose  ↵ confirm  esc ${focus.action === 'remove' ? 'keep the key' : 'stay signed in'}`;
    case 'add-button':
      return '↵ add provider  a add provider  / filter  ←→ tabs  q quit';
    case 'action':
      return '←→ choose  ↵ run  m model  esc back  ? help';
    case 'provider':
      return state.data.providers.some((p) => p.name === focus.account && p.state.ready)
        ? '↑↓ move  ↵ actions  / filter  a add  m model  ←→ tabs  q quit'
        : '↑↓ move  ↵ connect  / filter  a add  ←→ tabs  ? help  q quit';
    default: {
      const unhandled: never = focus;
      return unhandled;
    }
  }
}

export const PROVIDERS_TAB: TabLogic<'providers'> = {
  firstFocus,
  refit,
  keyShare: (focus) => (focus.at === 'provider' || focus.at === 'add-button' ? 'list' : focus.at === 'action' ? 'choices' : 'dialog'),
  onEscape(state, focus) {
    if (focus.at === 'action') return at(state, { at: 'provider', account: focus.account });
    if (!state.providerFilter) return null;
    const cleared = { ...state, providerFilter: '' };
    return at(cleared, firstFocus(cleared));
  },
  onKey,
  hint,
};
