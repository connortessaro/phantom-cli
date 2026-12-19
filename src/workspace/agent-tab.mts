import type { StartableAgentRow, WorkspaceData } from './data.mts';
import { PROVIDERS_TAB, openAddProvider } from './providers-tab.mts';
import { SETTINGS_TAB } from './settings-tab.mts';
import { NONE, isKey, type AgentFocus, type KeyPress, type Shared, type Step, type TabLogic, type TabState } from './state.mts';

type AgentState = TabState<'agent'>;

const at = (state: Shared, focus: AgentFocus): Step => ({ state: { ...state, tab: 'agent', focus }, effect: NONE });

/** The agents PHANTOM starts, the one run last first. */
export function orderedStartableAgents(data: WorkspaceData): StartableAgentRow[] {
  const startable = data.agents.filter((row): row is StartableAgentRow => row.starts);
  const last = data.lastRun?.agent;
  return last ? [...startable.filter((row) => row.agent === last), ...startable.filter((row) => row.agent !== last)] : startable;
}

function firstFocus(state: Shared): AgentFocus {
  const startable = orderedStartableAgents(state.data);
  if (!state.data.configured || state.data.problem || !startable.length) return { at: 'set-up' };
  const preferred = startable.find((row) => row.installed && row.agent === state.preferredAgent);
  const selected = preferred ?? startable.find((row) => row.installed) ?? startable[0];
  return { at: 'agent', agent: selected.agent };
}

/** The rows ↑↓ move between: the agents, then Set up until routing is saved; only Set up while local.json does not read. */
function agentRows(state: Shared): AgentFocus[] {
  if (state.data.problem) return [{ at: 'set-up' }];
  const agents = orderedStartableAgents(state.data).map((row): AgentFocus => ({ at: 'agent', agent: row.agent }));
  return state.data.configured ? agents : [...agents, { at: 'set-up' }];
}

const sameRow = (a: AgentFocus, b: AgentFocus) => (a.at === 'agent' && b.at === 'agent' ? a.agent === b.agent : a.at === b.at);

/** Set up: Providers while local.json does not read or no provider is ready, else Settings. */
export function openSetup(state: Shared): Step {
  if (state.data.problem) return { state: { ...state, tab: 'providers', focus: PROVIDERS_TAB.firstFocus(state) }, effect: NONE };
  if (state.data.providers.some((provider) => provider.state.ready)) return { state: { ...state, tab: 'settings', focus: SETTINGS_TAB.firstFocus(state) }, effect: NONE };
  return openAddProvider({ ...state, providerFilter: '' });
}

/** ↵ on a row: start the agent once routing is saved, or set up first and come back to it. */
function enterOn(state: AgentState, focus: AgentFocus): Step {
  if (focus.at === 'set-up') return openSetup(state);
  const row = state.data.agents.find((candidate): candidate is StartableAgentRow => candidate.starts && candidate.agent === focus.agent);
  if (!row?.installed) return { state, effect: NONE };
  if (row.routesHere && state.data.live.mode !== 'on') return { state: { ...state, tab: 'overview', focus: { at: 'sessions', top: 0 } }, effect: NONE };
  return row.routesHere ? { state, effect: { type: 'start-agent', agent: row.agent } } : openSetup({ ...state, preferredAgent: row.agent });
}

function onKey(state: AgentState, focus: AgentFocus, press: KeyPress): Step {
  if ('text' in press && /^[1-9]$/.test(press.text)) {
    const chosen = orderedStartableAgents(state.data)[Number(press.text) - 1];
    return chosen?.installed ? enterOn(state, { at: 'agent', agent: chosen.agent }) : { state, effect: NONE };
  }
  const rows = agentRows(state);
  const index = rows.findIndex((row) => sameRow(row, focus));
  if (isKey(press, 'up')) return index > 0 ? at(state, rows[index - 1]) : { state, effect: NONE };
  if (isKey(press, 'down')) return index < rows.length - 1 ? at(state, rows[index + 1]) : { state, effect: NONE };
  return isKey(press, 'enter') ? enterOn(state, focus) : { state, effect: NONE };
}

function hint(state: AgentState, focus: AgentFocus): string {
  if (focus.at === 'set-up') return '↑↓ move  ↵ set up  ←→ tabs  ? help  q quit';
  const row = state.data.agents.find((candidate) => candidate.agent === focus.agent);
  if (!row?.installed) return '↑↓ move  not installed  ←→ tabs  ? help  q quit';
  if (!state.data.configured) return '↑↓ move  ↵ set up  ←→ tabs  ? help  q quit';
  if (state.data.live.mode !== 'on') return '↑↓ move  ↵ overview  ←→ tabs  ? help  q quit';
  return '↑↓ move  ↵ start  1-4 start  ←→ tabs  ? help  q quit';
}

export const AGENT_TAB: TabLogic<'agent'> = {
  firstFocus,
  refit: (state, focus) => (agentRows(state).some((row) => sameRow(row, focus)) ? focus : firstFocus(state)),
  keyShare: () => 'list',
  onEscape: () => null,
  onKey,
  hint,
};
