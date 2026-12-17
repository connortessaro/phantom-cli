import { providerName, type Provider } from '../cli/accounts.mts';
import { PHANTOM_AI, phantomRouterNamed } from '../local/accounts.mts';
import { GATEWAY_LABEL, typedTarget, type Option } from './data.mts';
import { FIRST_SCOPE, highlightedIn, inScope, neighbor, type Scope } from './scope.mts';
import type { KeyPress } from './step.mts';

export type PickerFocus = {
  option: string | null;
  filter: string;
  scope: Scope;
  account?: string;
  browsingProviders?: boolean;
  selectedProvider?: string;
};

const accountOf = (value: string) => value.split(':', 1)[0];

function isRouter(value: string, providers: Provider[]) {
  const account = accountOf(value);
  return (
    Boolean(phantomRouterNamed(value.slice(account.length + 1))) &&
    (account === 'phantom' || providers.some((provider) => provider.name === account && provider.kind === PHANTOM_AI.provider))
  );
}

export function pickerView(options: Option[], providers: Provider[], focus: PickerFocus) {
  const groups = new Map<string, Option[]>();
  for (const provider of providers) {
    if (provider.state.ready && (!focus.account || provider.name === focus.account)) groups.set(provider.name, []);
  }
  for (const option of options) {
    if (isRouter(option.value, providers)) continue;
    const account = accountOf(option.value);
    const models = groups.get(account);
    if (models) models.push(option);
    else groups.set(account, [option]);
  }
  const query = focus.filter.trim().toLowerCase();
  const accounts = Array.from(groups, ([account, models]) => {
    const provider = providers.find((candidate) => candidate.name === account);
    const gateway = Boolean(models[0]?.phantomAi) || provider?.kind === PHANTOM_AI.provider;
    const name = gateway ? GATEWAY_LABEL : provider ? providerName(provider, providers) : account;
    const matches = models.filter(
      (model) => (!query || model.value.toLowerCase().includes(query) || model.label.toLowerCase().includes(query)) && (!gateway || inScope(model, focus.scope)),
    );
    return { account, name, gateway, models: matches };
  }).sort((a, b) => Number(!a.models.length) - Number(!b.models.length) || Number(b.gateway) - Number(a.gateway) || a.name.localeCompare(b.name));
  const preferred = focus.selectedProvider ?? accountOf(focus.option ?? '');
  const preferredGroup = accounts.find((group) => group.account === preferred);
  const active =
    focus.scope !== FIRST_SCOPE || preferredGroup?.models.length || focus.selectedProvider
      ? (preferredGroup ?? accounts[0])
      : (accounts.find((group) => group.models.length) ?? preferredGroup ?? accounts[0]);
  const models = active?.models ?? [];
  const selected = highlightedIn(models, focus.option);
  const allowManual = focus.scope === FIRST_SCOPE && focus.filter.includes(':') && !accounts.some((group) => group.models.length);
  const typed = allowManual ? typedTarget(focus.filter.trim(), providers) : null;
  const manual = typed && !isRouter(typed, providers) && (!focus.account || accountOf(typed) === focus.account) ? typed : null;
  return { accounts, active, models, selected, manual };
}

export function movePicker(focus: PickerFocus, press: KeyPress, options: Option[], providers: Provider[], current: string | null) {
  const view = (next: PickerFocus) => pickerView(options, providers, next);
  const { accounts, active, models, selected, manual } = view(focus);
  const key = 'key' in press ? press.key : null;
  const direction = key === 'up' ? -1 : key === 'down' ? 1 : 0;
  if ('text' in press || key === 'backspace') {
    const filter = 'text' in press ? focus.filter + press.text.replace(/[\x00-\x1f\x7f]/g, '') : focus.filter.slice(0, -1);
    const next = {
      ...focus,
      filter,
      browsingProviders: false,
      selectedProvider: focus.scope === FIRST_SCOPE ? undefined : active?.account,
    };
    const result = view(next);
    const exact = result.models.find((model) => model.label.toLowerCase() === filter.trim().toLowerCase());
    return { focus: { ...next, selectedProvider: result.active?.account, option: exact?.value ?? result.selected } };
  }
  if (focus.browsingProviders) {
    if (key === 'right' || key === 'enter') return { focus: { ...focus, browsingProviders: false } };
    const group = active && direction ? accounts[accounts.indexOf(active) + direction] : undefined;
    if (!group) return { focus };
    return { focus: { ...focus, selectedProvider: group.account, option: highlightedIn(group.models, current), scope: FIRST_SCOPE } };
  }
  if (key === 'left') return { focus: { ...focus, browsingProviders: true, selectedProvider: active?.account } };
  if (key === 'right' && active?.gateway) {
    const next = { ...focus, selectedProvider: active.account, scope: neighbor(focus.scope, 1) };
    return { focus: { ...next, option: view(next).selected } };
  }
  if (direction && selected) {
    const index = models.findIndex((model) => model.value === selected);
    return { focus: { ...focus, option: models[index + direction]?.value ?? selected } };
  }
  return { focus, target: key === 'enter' ? (selected ?? manual) : null };
}

export function pickerHints(focus: PickerFocus, gateway: boolean, action: string) {
  if (focus.browsingProviders) return '↑↓ provider  → models  esc close';
  return '← providers  ↑↓ move  ' + (gateway ? '→ filter  ' : '') + '↵ ' + action + '  esc close';
}
