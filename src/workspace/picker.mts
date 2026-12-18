import { providerName, type Provider } from '../cli/accounts.mts';
import { parseTarget } from '../local/config.mts';
import { sortOptionsForTier, typedTarget, type Option } from './data.mts';
import type { KeyPress, ModelTierRow, Shared } from './state.mts';

/** The model picker: the highlighted model, the search, and which column the arrows move in. `account` keeps it to one provider's models. */
export type PickerFocus = {
  option: string | null;
  filter: string;
  account?: string;
  column: 'providers' | 'models';
  selectedProvider?: string;
};

export const modelPool = (state: Shared): Option[] => (state.models.status === 'ready' ? state.models.options : []);

/** The models a tier can pick, the likeliest first: all of them, or one provider's. */
export function tierOptions(state: Shared, row: ModelTierRow, account?: string): Option[] {
  const options = modelPool(state);
  return sortOptionsForTier(account ? options.filter((option) => parseTarget(option.value)?.account === account) : options, row);
}

export const highlightedIn = (options: Option[], highlighted: string | null): string | null => (options.some((option) => option.value === highlighted) ? highlighted : (options[0]?.value ?? null));

export function pickerView(options: Option[], providers: Provider[], focus: PickerFocus) {
  const groups = new Map<string, Option[]>();
  for (const provider of providers) {
    if (provider.state.ready && (!focus.account || provider.name === focus.account)) groups.set(provider.name, []);
  }
  for (const option of options) {
    const target = parseTarget(option.value);
    if (!target) continue;
    const models = groups.get(target.account);
    if (models) models.push(option);
    else groups.set(target.account, [option]);
  }
  const query = focus.filter.trim().toLowerCase();
  const accounts = Array.from(groups, ([account, models]) => {
    const provider = providers.find((candidate) => candidate.name === account);
    const name = provider ? providerName(provider, providers) : account;
    const matches = models.filter((model) => !query || model.value.toLowerCase().includes(query) || model.label.toLowerCase().includes(query));
    return { account, name, models: matches };
  }).sort((a, b) => Number(!a.models.length) - Number(!b.models.length) || a.name.localeCompare(b.name));
  const preferred = focus.selectedProvider ?? parseTarget(focus.option ?? '')?.account;
  const preferredGroup = accounts.find((group) => group.account === preferred);
  const active = preferredGroup?.models.length || focus.selectedProvider ? (preferredGroup ?? accounts[0]) : (accounts.find((group) => group.models.length) ?? preferredGroup ?? accounts[0]);
  const models = active?.models ?? [];
  const selected = highlightedIn(models, focus.option);
  const allowManual = focus.filter.includes(':') && !accounts.some((group) => group.models.length);
  const typed = allowManual ? typedTarget(focus.filter.trim(), providers) : null;
  const manual = typed && (!focus.account || parseTarget(typed)?.account === focus.account) ? typed : null;
  return { accounts, active, models, selected, manual };
}

export function movePicker(focus: PickerFocus, press: KeyPress, options: Option[], providers: Provider[], current: string | null) {
  const view = (next: PickerFocus) => pickerView(options, providers, next);
  const { accounts, active, models, selected, manual } = view(focus);
  const key = 'key' in press ? press.key : null;
  const direction = key === 'up' ? -1 : key === 'down' ? 1 : 0;
  if ('text' in press || key === 'backspace') {
    const filter = 'text' in press ? focus.filter + press.text.replace(/[\x00-\x1f\x7f]/g, '') : focus.filter.slice(0, -1);
    const next: PickerFocus = { ...focus, filter, column: 'models', selectedProvider: undefined };
    const result = view(next);
    const exact = result.models.find((model) => model.label.toLowerCase() === filter.trim().toLowerCase());
    return { focus: { ...next, selectedProvider: result.active?.account, option: exact?.value ?? result.selected } };
  }
  if (focus.column === 'providers') {
    if (key === 'right' || key === 'enter') return { focus: { ...focus, column: 'models' as const } };
    const group = active && direction ? accounts[accounts.indexOf(active) + direction] : undefined;
    if (!group) return { focus };
    return { focus: { ...focus, selectedProvider: group.account, option: highlightedIn(group.models, current) } };
  }
  if (key === 'left') return { focus: { ...focus, column: 'providers' as const, selectedProvider: active?.account } };
  if (direction && selected) {
    const index = models.findIndex((model) => model.value === selected);
    return { focus: { ...focus, option: models[index + direction]?.value ?? selected } };
  }
  return { focus, target: key === 'enter' ? (selected ?? manual) : null };
}

export function pickerHints(focus: PickerFocus, action: string) {
  if (focus.column === 'providers') return '↑↓ provider  → models  esc close';
  return '← providers  ↑↓ move  ↵ ' + action + '  esc close';
}
