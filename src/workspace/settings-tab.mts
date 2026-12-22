import { CHECKBOX_ROW, providerOfTarget, type TierRow } from './data.mts';
import { consentFits } from './layout.mts';
import { modelPool, movePicker, pickerHints, tierOptions } from './picker.mts';
import { accountActions, openAddProvider, triggerProviderAction } from './providers-tab.mts';
import { SENSITIVITIES, TIER_NAME, type Sensitivity } from '../local/config.mts';
import type { Provider } from '../cli/accounts.mts';
import {
  MODEL_ROWS,
  NONE,
  SETTINGS_ROWS,
  isKey,
  isText,
  running,
  type KeyPress,
  type ModelTierRow,
  type ModelPickerFocus,
  type SettingsFocus,
  type SettingsRow,
  type Shared,
  type Step,
  type TabLogic,
  type TabState,
} from './state.mts';

type SettingsState = TabState<'settings'>;
type PickerState = TabState<'settings' | 'agent'>;

const at = (state: Shared, focus: SettingsFocus): Step => ({ state: { ...state, tab: 'settings', focus }, effect: NONE });
const setting = (row: SettingsRow): SettingsFocus => ({ at: 'setting', row });

/** A row's value as the screen shows it; a tier picked before the other one was is still unsaved. */
export const rowValue = (state: Shared, row: SettingsRow): string => {
  if (row === 'standard' || row === 'frontier') return state.pendingTiers[row] ?? state.data.saved[row];
  if (row === 'log') return state.data.localLog ? 'on' : 'off';
  return state.data.saved[row as TierRow];
};

const isModelRow = (row: SettingsRow): row is ModelTierRow => (MODEL_ROWS as readonly SettingsRow[]).includes(row);

/** The rows ↑↓ move between. While local.json does not read, the tab shows only the problem. */
const settingRows = (state: Shared): readonly SettingsRow[] => (state.data.problem ? [] : SETTINGS_ROWS);

function firstFocus(state: Shared): SettingsFocus {
  return setting(state.pendingTiers.standard ? 'frontier' : 'standard');
}

/** The provider a tier is saved on, when it still needs connecting. */
function providerNeedingConnection(state: Shared, row: ModelTierRow): Provider | undefined {
  const provider = providerOfTarget(rowValue(state, row), state.data.providers);
  return provider && !provider.state.ready ? provider : undefined;
}

function closePicker(state: PickerState, row: ModelTierRow): PickerState {
  return state.tab === 'agent' ? { ...state, focus: { at: 'tier', row } } : { ...state, focus: setting(row) };
}

function instantSaveTier(state: PickerState, row: ModelTierRow, value: string): Step {
  const closed = closePicker(state, row);
  if (state.data.saved.standard) {
    const argv = ['settings', `--${row}`, value];
    return running(closed, argv, { type: 'run', argv });
  }
  const pendingTiers = { ...(state.tab === 'agent' ? state.data.routing : state.pendingTiers), [row]: value };
  const other: ModelTierRow = row === 'standard' ? 'frontier' : 'standard';
  if (pendingTiers.standard && pendingTiers.frontier) {
    const argv = ['settings', '--standard', pendingTiers.standard, '--frontier', pendingTiers.frontier];
    return running(closed.tab === 'agent' ? closed : { ...closed, pendingTiers }, argv, { type: 'run', argv });
  }
  return { state: { ...state, tab: 'settings', pendingTiers, focus: setting(other), transientStatus: { text: `Pick ${TIER_NAME[other]} to save`, tone: 'warn' } }, effect: NONE };
}

function cycleSensitivity(state: SettingsState): Step {
  const current = rowValue(state, 'sensitivity') as Sensitivity;
  const next = SENSITIVITIES[(SENSITIVITIES.indexOf(current) + 1) % SENSITIVITIES.length];
  const argv = ['settings', '--sensitivity', next];
  return running(state, argv, { type: 'run', argv });
}

function toggleLog(state: SettingsState): Step {
  const argv = ['settings', '--log', state.data.localLog ? 'off' : 'on'];
  return running(state, argv, { type: 'run', argv });
}

function toggleImproveAiModel(state: SettingsState): Step {
  if (rowValue(state, CHECKBOX_ROW) === 'on') {
    const argv = ['settings', '--improve-ai-model', 'off'];
    return running(state, argv, { type: 'run', argv });
  }
  if (!consentFits(state.data.improveAiModelAsk, state.size)) {
    return { state: { ...state, transientStatus: { text: 'Make the window taller to read what Improve AI model shares', tone: 'warn' } }, effect: NONE };
  }
  return at(state, { at: 'consent', highlighted: 'cancel' });
}

/** Enter on a tier: the model picker, or Providers when no provider is connected yet. */
export function openTierPicker(state: PickerState, row: ModelTierRow): Step {
  if (!modelPool(state).length && !state.data.providers.some((provider) => provider.state.ready)) {
    const own = providerNeedingConnection(state, row);
    return own ? triggerProviderAction(state, own.name, accountActions(own)[0]) : openAddProvider(state);
  }
  const saved = pickerValue(state, row) || null;
  const load = state.models.status === 'idle';
  const focus: ModelPickerFocus = { at: 'model-picker', row, option: saved ?? tierOptions(state, row)[0]?.value ?? null, filter: '', column: 'models' };
  return { state: { ...state, focus, models: load ? { status: 'loading' } : state.models }, effect: load ? { type: 'load-models' } : NONE };
}

function onSettingRow(state: SettingsState, row: SettingsRow, press: KeyPress): Step {
  const rows = settingRows(state);
  const index = rows.indexOf(row);
  if (isKey(press, 'up')) return index > 0 ? at(state, setting(rows[index - 1])) : { state, effect: NONE };
  if (isKey(press, 'down')) return index < rows.length - 1 ? at(state, setting(rows[index + 1])) : { state, effect: NONE };
  if (isKey(press, 'enter') || isText(press, ' ')) {
    if (row === 'sensitivity') return cycleSensitivity(state);
    if (row === 'log') return toggleLog(state);
    if (row === CHECKBOX_ROW) return toggleImproveAiModel(state);
  }
  return isKey(press, 'enter') && isModelRow(row) ? openTierPicker(state, row) : { state, effect: NONE };
}

export const pickerValue = (state: PickerState, row: ModelTierRow) => state.tab === 'agent' ? state.data.routing[row] : rowValue(state, row);

export function onModelPicker(state: PickerState, focus: ModelPickerFocus, press: KeyPress): Step {
  if (isKey(press, 'escape')) return { state: closePicker(state, focus.row), effect: NONE };
  const options = tierOptions(state, focus.row, focus.account);
  const next = movePicker(focus, press, options, state.data.providers, pickerValue(state, focus.row));
  return next.target ? instantSaveTier(state, focus.row, next.target) : { state: { ...state, focus: { ...focus, ...next.focus } }, effect: NONE };
}

function onConsent(state: SettingsState, focus: Extract<SettingsFocus, { at: 'consent' }>, press: KeyPress): Step {
  if (isKey(press, 'left', 'right')) return at(state, { ...focus, highlighted: focus.highlighted === 'confirm' ? 'cancel' : 'confirm' });
  if (isKey(press, 'enter') && focus.highlighted === 'confirm') {
    const argv = ['settings', '--improve-ai-model', 'on'];
    return running({ ...state, focus: setting(CHECKBOX_ROW) }, argv, { type: 'run', argv });
  }
  return isKey(press, 'escape', 'enter') ? at(state, setting(CHECKBOX_ROW)) : { state, effect: NONE };
}

function onKey(state: SettingsState, focus: SettingsFocus, press: KeyPress): Step {
  switch (focus.at) {
    case 'setting':
      return onSettingRow(state, focus.row, press);
    case 'model-picker':
      return onModelPicker(state, focus, press);
    case 'consent':
      return onConsent(state, focus, press);
    default: {
      const unhandled: never = focus;
      return unhandled;
    }
  }
}

function settingHint(state: SettingsState, row: SettingsRow): string {
  if (row === 'sensitivity') return '↑↓ move  ↵ cycle  ←→ tabs  esc home  q quit';
  if (row === 'log' || row === CHECKBOX_ROW) return '↑↓ move  space toggle  ←→ tabs  esc home  q quit';
  if (!state.data.providers.some((provider) => provider.state.ready)) {
    const own = providerNeedingConnection(state, row);
    return `↑↓ move  ↵ ${own ? `connect ${own.label}` : 'add provider'}  ←→ tabs  esc home  q quit`;
  }
  return '↑↓ move  ↵ pick model  ←→ tabs  esc home  q quit';
}

function hint(state: SettingsState, focus: SettingsFocus): string {
  switch (focus.at) {
    case 'setting':
      return settingHint(state, focus.row);
    case 'model-picker':
      return pickerHints(focus, state.data.saved.standard || state.pendingTiers[focus.row === 'standard' ? 'frontier' : 'standard'] ? 'save' : 'choose');
    case 'consent':
      return '←→ choose  ↵ confirm  esc cancel';
    default: {
      const unhandled: never = focus;
      return unhandled;
    }
  }
}

export const SETTINGS_TAB: TabLogic<'settings'> = {
  firstFocus,
  refit: (state, focus) => (focus.at === 'setting' && !settingRows(state).includes(focus.row) ? firstFocus(state) : focus),
  keyShare: (focus) => (focus.at === 'setting' ? 'list' : 'dialog'),
  onEscape: () => null,
  onKey,
  hint,
};
