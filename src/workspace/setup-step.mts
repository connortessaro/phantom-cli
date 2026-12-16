// docs: The first-run setup wizard's data, state and one reducer, `setupStep(state, key)`, which returns the next state and the one effect to carry out, the same effects the settings workspace uses (workspace/step.mts). Four steps: Accounts lists the accounts already found on this computer and offers the others (ChatGPT's sign-in, and the key accounts in `OFFERED_KEY_ACCOUNTS`), the key typed into the focused row's field going to `phantom settings key set <account> --stdin` on Enter; Phantom AI offers `phantom login` with the terminal handed back, or Skip, and is passed over when already signed in; Tiers picks Standard and Frontier from the connected accounts' models, switching between the Phantom AI scopes with Left and Right (workspace/scope.mts), and saves both with `phantom settings --standard --frontier` on Tab; Done names the saved tiers and offers the agents phantom starts, or Later. Shift+Tab goes back a step, Esc leaves (asking first when tier choices are not saved), and Ctrl+C stops with 130. Never keeps a key once its command runs
import { matching } from '../core/pick.mts';
import type { Env } from '../core/state.mts';
import { loadCatalog } from '../catalog/catalog.mts';
import { CHATGPT_PLAN, PHANTOM_AI, howToConnect, providerLabel, providerNamed } from '../local/accounts.mts';
import { TIERS, TIER_NAME, type Tier } from '../local/config.mts';
import { OFFERED_KEY_ACCOUNTS, providerName, type Provider } from '../cli/accounts.mts';
import { isRoutedAgent } from '../agents/found.mts';
import { onPath, type Agent } from '../agents/command.mts';
import { readWorkspace, typedTarget, type ModelOptions, type Option, type WorkspaceData } from './data.mts';
import { FIRST_SCOPE, hasScopes, highlightedIn, inScope, neighbor, type Scope } from './scope.mts';
import { commandLine, resultText, tooSmall, type CommandResult, type Effect, type KeyPress, type NamedKey, type Size } from './step.mts';

export type FoundAccount = { name: string; label: string; detail: string };
export type OfferedAccount = { name: string; label: string; signIn: boolean };
export type StartableAgent = { agent: Agent; name: string };

export type SetupData = {
  workspace: WorkspaceData;
  found: FoundAccount[];
  offered: OfferedAccount[];
  phantomSignedIn: boolean;
  agents: StartableAgent[];
};

export const SETUP_STEPS = ['accounts', 'phantom', 'tiers', 'done'] as const;
export type SetupStepName = (typeof SETUP_STEPS)[number];

export type PhantomChoice = 'sign-in' | 'skip';
export const LATER = 'later';

export type SetupFocus =
  | { at: 'offered'; name: string; typed: string }
  | { at: 'nothing' }
  | { at: 'phantom'; choice: PhantomChoice }
  | { at: 'tier'; tier: Tier }
  | { at: 'dropdown'; tier: Tier; option: string | null; filter: string; scope: Scope }
  | { at: 'agent'; value: string }
  | { at: 'leave'; yes: boolean; back: SetupFocus };

export type SetupState = {
  data: SetupData;
  size: Size;
  step: SetupStepName;
  focus: SetupFocus;
  picks: Record<Tier, string | null>;
  models: ModelOptions;
  running: string[] | null;
  result: CommandResult | null;
  note: string | null;
};

type SetupMove = { state: SetupState; effect: Effect };

const NONE: Effect = { type: 'none' };

export const TIER_HINT: Record<Tier, string> = {
  standard: 'most steps. Pick something cheap and fast.',
  frontier: 'hard steps and retries. Pick your strongest model.',
};

function foundDetail(p: Provider, keychain: boolean): string {
  if (p.kind === CHATGPT_PLAN.provider || p.kind === PHANTOM_AI.provider) return '✓ signed in';
  switch (p.source?.from) {
    case 'env':
      return `✓ key from ${p.source.name}`;
    case 'saved':
      return keychain ? '✓ key in the macOS Keychain' : '✓ key saved by phantom';
    case 'keychain':
      return `✓ key from the Keychain item "${p.source.service}"`;
    default:
      return '✓ key found';
  }
}

export function setupData(env: Env, workspace: WorkspaceData): SetupData {
  const catalog = loadCatalog(env);
  const providers = workspace.providers;
  const ready = providers.filter((p) => p.state.ready);
  const connected = (provider: string) => ready.some((p) => p.kind === provider);
  const chatgpt = providers.find((p) => p.kind === CHATGPT_PLAN.provider);
  const offeredKeys = OFFERED_KEY_ACCOUNTS.flatMap((name): OfferedAccount[] => {
    const listed = providers.find((p) => p.name === name);
    const provider = listed?.kind ?? providerNamed(catalog, name);
    if (!provider || connected(provider) || howToConnect(catalog, provider).by !== 'key') return [];
    return [{ name, label: listed ? providerName(listed, providers) : providerLabel(catalog, provider), signIn: false }];
  });
  return {
    workspace,
    found: ready.filter((p) => p.kind !== PHANTOM_AI.provider).map((p) => ({ name: p.name, label: providerName(p, providers), detail: foundDetail(p, workspace.keychain) })),
    offered: [...(chatgpt && !chatgpt.state.ready ? [{ name: chatgpt.name, label: CHATGPT_PLAN.label, signIn: true }] : []), ...offeredKeys],
    phantomSignedIn: providers.some((p) => p.kind === PHANTOM_AI.provider && p.state.ready),
    agents: workspace.agents.flatMap((a) => (a.installed && a.starts && isRoutedAgent(a.agent) ? [{ agent: a.agent, name: a.name }] : [])),
  };
}

export const readSetup = (env: Env, installed: (bin: string) => boolean = onPath): SetupData => setupData(env, readWorkspace(env, installed));

const accountOf = (value: string) => value.slice(0, value.indexOf(':'));

const readyAccount = (data: SetupData, name: string) => data.workspace.providers.some((p) => p.state.ready && p.name === name);

export function startPicks(data: SetupData): Record<Tier, string | null> {
  const pick = (tier: Tier) => {
    const saved = data.workspace.saved[tier];
    return readyAccount(data, accountOf(saved)) ? saved : null;
  };
  return { standard: pick('standard'), frontier: pick('frontier') };
}

function accountsFocus(data: SetupData, near?: string): SetupFocus {
  if (!data.offered.length) return { at: 'nothing' };
  const kept = data.offered.find((o) => o.name === near);
  return { at: 'offered', name: (kept ?? data.offered[0]).name, typed: '' };
}

export function startSetup(data: SetupData, size: Size): SetupState {
  return { data, size, step: 'accounts', focus: accountsFocus(data), picks: startPicks(data), models: { status: 'idle' }, running: null, result: null, note: null };
}

const isKey = (press: KeyPress, ...names: NamedKey[]) => 'key' in press && names.includes(press.key);
const typed = (press: KeyPress) => ('text' in press ? press.text.replace(/[\x00-\x1f\x7f]/g, '') : '');
const at = (state: SetupState, focus: SetupFocus): SetupMove => ({ state: { ...state, focus }, effect: NONE });
const stay = (state: SetupState): SetupMove => ({ state, effect: NONE });
const run = (state: SetupState, effect: Extract<Effect, { argv: string[] }>): SetupMove => ({ state: { ...state, running: effect.argv }, effect });

function goTo(state: SetupState, step: SetupStepName): SetupMove {
  const next = { ...state, step, note: null };
  switch (step) {
    case 'accounts':
      return at(next, accountsFocus(state.data));
    case 'phantom':
      return state.data.phantomSignedIn ? goTo(state, 'tiers') : at(next, { at: 'phantom', choice: 'sign-in' });
    case 'tiers':
      return at(next, { at: 'tier', tier: 'standard' });
    case 'done':
      return at(next, { at: 'agent', value: state.data.agents[0]?.agent ?? LATER });
  }
}

const back = (state: SetupState): SetupMove => (state.step === 'tiers' && !state.data.phantomSignedIn ? goTo(state, 'phantom') : goTo(state, 'accounts'));

export const unsavedPicks = (state: SetupState) => state.step === 'tiers' && TIERS.some((tier) => state.picks[tier] !== startPicks(state.data)[tier]);

function leave(state: SetupState): SetupMove {
  if (unsavedPicks(state)) return at(state, { at: 'leave', yes: false, back: state.focus });
  return { state, effect: { type: 'exit', code: 0 } };
}

function onOffered(state: SetupState, focus: Extract<SetupFocus, { at: 'offered' }>, press: KeyPress): SetupMove {
  const rows = state.data.offered;
  const index = rows.findIndex((o) => o.name === focus.name);
  const row = rows[index];
  if (isKey(press, 'tab')) return goTo(state, 'phantom');
  if (isKey(press, 'escape')) return focus.typed ? at(state, { ...focus, typed: '' }) : leave(state);
  if (isKey(press, 'up')) return at(state, { at: 'offered', name: rows[Math.max(0, index - 1)].name, typed: '' });
  if (isKey(press, 'down')) return at(state, { at: 'offered', name: rows[Math.min(rows.length - 1, index + 1)].name, typed: '' });
  if (isKey(press, 'backspace')) return at(state, { ...focus, typed: focus.typed.slice(0, -1) });
  if (isKey(press, 'enter')) {
    if (row.signIn) return run({ ...state, focus: { ...focus, typed: '' } }, { type: 'hand-back', argv: ['settings', 'chatgpt', 'login'] });
    const key = focus.typed.trim();
    if (!key) return stay({ ...state, note: `Paste or type the ${row.label} key first.` });
    return run({ ...state, focus: { ...focus, typed: '' } }, { type: 'run-with-input', argv: ['settings', 'key', 'set', row.name, '--stdin'], input: key });
  }
  if ('text' in press && !row.signIn) return at(state, { ...focus, typed: focus.typed + typed(press) });
  return stay(state);
}

function onPhantom(state: SetupState, focus: Extract<SetupFocus, { at: 'phantom' }>, press: KeyPress): SetupMove {
  if (isKey(press, 'shift-tab')) return back(state);
  if (isKey(press, 'tab')) return goTo(state, 'tiers');
  if (isKey(press, 'escape')) return leave(state);
  if (isKey(press, 'up', 'down')) return at(state, { at: 'phantom', choice: focus.choice === 'sign-in' ? 'skip' : 'sign-in' });
  if (!isKey(press, 'enter')) return stay(state);
  if (focus.choice === 'skip') return goTo(state, 'tiers');
  return run(state, { type: 'hand-back', argv: ['login'] });
}

export const modelPool = (state: SetupState): Option[] => (state.models.status === 'ready' ? state.models.options : []);

export function modelOptions(state: SetupState, filter: string, scope: Scope = FIRST_SCOPE): Option[] {
  return matching(modelPool(state).filter((option) => inScope(option, scope)), filter);
}

function save(state: SetupState): SetupMove {
  const missing = TIERS.filter((tier) => !state.picks[tier]);
  if (missing.length) return stay({ ...state, note: `Choose a model for ${missing.map((tier) => TIER_NAME[tier]).join(' and ')} first.` });
  const argv = ['settings', '--standard', state.picks.standard!, '--frontier', state.picks.frontier!];
  return run(state, { type: 'run', argv });
}

function onTier(state: SetupState, focus: Extract<SetupFocus, { at: 'tier' }>, press: KeyPress): SetupMove {
  if (isKey(press, 'shift-tab')) return back(state);
  if (isKey(press, 'tab')) return save(state);
  if (isKey(press, 'escape')) return leave(state);
  if (isKey(press, 'up', 'down')) return at(state, { at: 'tier', tier: focus.tier === 'standard' ? 'frontier' : 'standard' });
  if (!isKey(press, 'enter')) return stay(state);
  const opened = { ...state, focus: { at: 'dropdown', tier: focus.tier, option: state.picks[focus.tier], filter: '', scope: FIRST_SCOPE } as SetupFocus };
  if (state.models.status === 'idle') return { state: { ...opened, models: { status: 'loading' } }, effect: { type: 'load-models' } };
  return stay(withFirstOption(opened));
}

function onDropdown(state: SetupState, focus: Extract<SetupFocus, { at: 'dropdown' }>, press: KeyPress): SetupMove {
  const options = modelOptions(state, focus.filter, focus.scope);
  const index = options.findIndex((o) => o.value === focus.option);
  const choose = (value: string) => at({ ...state, picks: { ...state.picks, [focus.tier]: value }, note: null }, { at: 'tier', tier: focus.tier });
  if (isKey(press, 'escape')) return at(state, { at: 'tier', tier: focus.tier });
  if (isKey(press, 'tab')) return save({ ...state, focus: { at: 'tier', tier: focus.tier } });
  if (isKey(press, 'shift-tab')) return back(state);
  if (isKey(press, 'left', 'right')) {
    if (!hasScopes(modelPool(state))) return stay(state);
    const scope = neighbor(focus.scope, isKey(press, 'left') ? -1 : 1);
    return at(state, { ...focus, scope, option: highlightedIn(modelOptions(state, focus.filter, scope), focus.option) });
  }
  if (isKey(press, 'up')) return options.length ? at(state, { ...focus, option: options[Math.max(0, index - 1)].value }) : stay(state);
  if (isKey(press, 'down')) return options.length ? at(state, { ...focus, option: options[Math.min(options.length - 1, index + 1)].value }) : stay(state);
  if (isKey(press, 'enter')) {
    if (index !== -1) return choose(options[index].value);
    const target = options.length ? null : typedTarget(focus.filter.trim(), state.data.workspace.providers);
    return target ? choose(target) : stay(state);
  }
  if (!isKey(press, 'backspace') && !('text' in press)) return stay(state);
  const filter = isKey(press, 'backspace') ? focus.filter.slice(0, -1) : focus.filter + typed(press);
  return at(state, { ...focus, filter, option: highlightedIn(modelOptions(state, filter, focus.scope), focus.option) });
}

export const agentRows = (data: SetupData): string[] => [...data.agents.map((a) => a.agent), LATER];

function onAgent(state: SetupState, focus: Extract<SetupFocus, { at: 'agent' }>, press: KeyPress): SetupMove {
  const rows = agentRows(state.data);
  const index = rows.indexOf(focus.value);
  const pick = (value: string): SetupMove => {
    const agent = state.data.agents.find((a) => a.agent === value);
    return { state, effect: agent ? { type: 'start-agent', agent: agent.agent } : { type: 'exit', code: 0 } };
  };
  if (isKey(press, 'escape')) return { state, effect: { type: 'exit', code: 0 } };
  if (isKey(press, 'up')) return at(state, { at: 'agent', value: rows[Math.max(0, index - 1)] });
  if (isKey(press, 'down', 'tab')) return at(state, { at: 'agent', value: rows[Math.min(rows.length - 1, index + 1)] });
  if (isKey(press, 'enter')) return pick(focus.value);
  const text = typed(press);
  if (text === 'l') return pick(LATER);
  const numbered = /^[1-9]$/.test(text) ? state.data.agents[Number(text) - 1] : undefined;
  return numbered ? pick(numbered.agent) : stay(state);
}

function onLeave(state: SetupState, focus: Extract<SetupFocus, { at: 'leave' }>, press: KeyPress): SetupMove {
  if (isKey(press, 'left', 'right', 'tab', 'shift-tab')) return at(state, { ...focus, yes: !focus.yes });
  if (isKey(press, 'escape') || (isKey(press, 'enter') && !focus.yes)) return at(state, focus.back);
  if (isKey(press, 'enter')) return { state, effect: { type: 'exit', code: 0 } };
  return stay(state);
}

export function setupStep(state: SetupState, press: KeyPress): SetupMove {
  if (isKey(press, 'ctrl-c')) return { state, effect: { type: 'exit', code: 130 } };
  if (state.running) return stay(state);
  const fresh = { ...state, result: null, note: null };
  if (tooSmall(state.size)) return isKey(press, 'escape') ? { state: fresh, effect: { type: 'exit', code: 0 } } : stay(fresh);
  const focus = state.focus;
  switch (focus.at) {
    case 'offered':
      return onOffered(fresh, focus, press);
    case 'nothing':
      if (isKey(press, 'tab')) return goTo(fresh, 'phantom');
      return isKey(press, 'escape') ? leave(fresh) : stay(fresh);
    case 'phantom':
      return onPhantom(fresh, focus, press);
    case 'tier':
      return onTier(fresh, focus, press);
    case 'dropdown':
      return onDropdown(fresh, focus, press);
    case 'agent':
      return onAgent(fresh, focus, press);
    case 'leave':
      return onLeave(fresh, focus, press);
  }
}

const savedRouting = (result: CommandResult) => result.code === 0 && result.argv[0] === 'settings' && result.argv.includes('--standard') && result.argv.includes('--frontier');

export function setupCommandDone(state: SetupState, data: SetupData, result: CommandResult): SetupState {
  const next: SetupState = { ...state, data, running: null, result, models: { status: 'idle' } };
  if (savedRouting(result)) return goTo({ ...next, result: null }, 'done').state;
  if (result.argv[0] === 'login') {
    if (data.phantomSignedIn) return goTo({ ...next, result: null }, 'tiers').state;
    return { ...next, result: null, note: 'Sign-in did not finish. Choose Sign in to try again, or Skip.' };
  }
  if (state.step === 'accounts' && state.focus.at === 'offered') return { ...next, focus: accountsFocus(data, nextOffered(state.data, data, state.focus.name)) };
  return next;
}

function nextOffered(before: SetupData, after: SetupData, name: string): string | undefined {
  if (after.offered.some((o) => o.name === name)) return name;
  const was = before.offered.findIndex((o) => o.name === name);
  return before.offered.slice(was + 1).find((o) => after.offered.some((a) => a.name === o.name))?.name;
}

export function setupEffectFailed(state: SetupState, err: unknown): SetupState {
  return { ...state, running: null, models: state.models.status === 'loading' ? { status: 'idle' } : state.models, result: { argv: state.running ?? [], code: 1, output: err instanceof Error ? err.message : String(err) } };
}

function withFirstOption(state: SetupState): SetupState {
  const focus = state.focus;
  if (focus.at !== 'dropdown' || focus.option !== null) return state;
  return { ...state, focus: { ...focus, option: modelOptions(state, focus.filter, focus.scope)[0]?.value ?? null } };
}

export const setupWithModels = (state: SetupState, models: ModelOptions): SetupState => withFirstOption({ ...state, models });

export const setupResized = (state: SetupState, size: Size): SetupState => ({ ...state, size });

export function setupOutcome(state: SetupState): { good: boolean; text: string } | null {
  if (state.result) return { good: state.result.code === 0, text: `${state.result.code === 0 ? '✓' : '✗'} ${resultText(state.result).headline}` };
  return state.note ? { good: false, text: state.note } : null;
}

export function setupHints(state: SetupState): string {
  if (state.running) return `running ${commandLine(state.running)}…`;
  if (tooSmall(state.size)) return 'esc leave';
  const focus = state.focus;
  switch (focus.at) {
    case 'offered': {
      const row = state.data.offered.find((o) => o.name === focus.name);
      if (row?.signIn) return '↵ sign in  ↑↓ move  tab next step  esc leave';
      return focus.typed ? '↵ save key  esc cancel  ↑↓ move  tab next step' : '↵ save key  ↑↓ move  tab next step  esc leave';
    }
    case 'nothing':
      return 'tab next step  esc leave';
    case 'phantom':
      return '↑↓ move  ↵ choose  shift+tab back  esc leave';
    case 'tier':
      return '↑↓ move  ↵ choose  shift+tab back  tab save routing';
    case 'dropdown':
      return hasScopes(modelPool(state)) ? 'type to filter  ←→ scope  ↑↓ move  ↵ choose  esc close' : 'type to filter  ↑↓ move  ↵ choose  esc close';
    case 'agent':
      return '↑↓ move  ↵ start  esc done';
    case 'leave':
      return '←→ choose  ↵ confirm  esc stay';
  }
}
