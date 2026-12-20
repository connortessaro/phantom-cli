import type { Agent } from '../agents/command.mts';
import type { ConnectionReview } from '../bridge/connection.mts';
import { providerOfTarget, type StartableAgentRow, type WorkspaceActivity, type WorkspaceData } from './data.mts';
import { SCREEN_CHROME_ROWS, type Size } from './layout.mts';
import { PROVIDERS_TAB, openAddProvider } from './providers-tab.mts';
import { pickerHints } from './picker.mts';
import { SETTINGS_TAB, openTierPicker, onModelPicker } from './settings-tab.mts';
import { MODEL_ROWS, NONE, isKey, isText, running, type AgentFocus, type KeyPress, type Shared, type Step, type TabLogic, type TabState } from './state.mts';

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
  if ((!state.data.configured && !state.data.recommended) || state.data.problem || !startable.length) return { at: 'set-up' };
  const preferred = startable.find((row) => row.installed && row.agent === state.preferredAgent);
  const approved = startable.find((row) => row.installed && state.data.live.approvedHere.includes(row.agent));
  const selected = preferred ?? approved ?? startable.find((row) => row.installed) ?? startable[0];
  return { at: 'agent', agent: selected.agent };
}

function agentRows(state: Shared): AgentFocus[] {
  if (state.data.problem) return [{ at: 'set-up' }];
  const agents = orderedStartableAgents(state.data).map((row): AgentFocus => ({ at: 'agent', agent: row.agent }));
  if (state.data.projectProblem || state.data.retiredProvider) return agents;
  if (!state.data.configured && !state.data.recommended) return [...agents, { at: 'set-up' }];
  return [...agents, ...MODEL_ROWS.map((row): AgentFocus => ({ at: 'tier', row }))];
}

function sameRow(a: AgentFocus, b: AgentFocus) {
  if (a.at === 'agent') return b.at === 'agent' && a.agent === b.agent;
  if (a.at === 'tier') return b.at === 'tier' && a.row === b.row;
  return a.at === b.at;
}

/** Set up: Providers while local.json does not read or no provider is ready, else Settings. */
export function openSetup(state: Shared): Step {
  if (state.data.problem) return { state: { ...state, tab: 'providers', focus: PROVIDERS_TAB.firstFocus(state) }, effect: NONE };
  if (state.data.providers.some((provider) => provider.state.ready)) return { state: { ...state, tab: 'settings', focus: SETTINGS_TAB.firstFocus(state) }, effect: NONE };
  return openAddProvider({ ...state, providerFilter: '' });
}

export const missingRoutingProvider = (data: WorkspaceData) =>
  [data.routing.standard, data.routing.frontier]
    .map((target) => providerOfTarget(target, data.providers))
    .find((provider) => provider && !provider.state.ready);

export function agentRowAction(data: WorkspaceData, row: StartableAgentRow) {
  if (!row.installed) return { kind: 'unavailable', label: 'Not installed' } as const;
  if (data.live.mode !== 'on') return { kind: 'direct', label: 'Start without PHANTOM' } as const;
  if (data.projectProblem && data.recommended) return { kind: 'setup', label: 'Choose defaults' } as const;
  if (data.projectProblem) return { kind: 'unavailable', label: 'Check phantom.toml' } as const;
  if (data.live.approvalsUnavailable) return { kind: 'unavailable', label: 'Check state folder' } as const;
  if ((!data.configured && !data.recommended) || data.problem) {
    const label = data.providers.some((provider) => provider.state.ready) && !data.problem ? 'Choose models' : 'Connect provider';
    return { kind: 'setup', label } as const;
  }
  const provider = missingRoutingProvider(data);
  if (data.retiredProvider) return { kind: 'setup', label: 'Replace models' } as const;
  if (provider) return { kind: 'provider', account: provider.name, label: `Connect ${provider.label}` } as const;
  if (data.live.approvedHere.includes(row.agent)) return { kind: 'start', label: 'Start' } as const;
  return { kind: 'review', label: data.live.needsReview.includes(row.agent) ? 'Review changes' : 'Review & start' } as const;
}

function runMode(state: AgentState, command: 'on' | 'off' | 'pause' | 'resume') {
  const argv = [command, '--table'];
  return running(state, argv, { type: 'run', argv });
}

function enterOn(state: AgentState, agent: Agent): Step {
  const row = orderedStartableAgents(state.data).find((candidate) => candidate.agent === agent);
  if (!row) return { state, effect: NONE };
  const selected: AgentState = { ...state, preferredAgent: agent, focus: { at: 'agent', agent } };
  const action = agentRowAction(state.data, row);
  switch (action.kind) {
    case 'direct':
      return at(selected, { at: 'direct', agent, highlighted: 'cancel' });
    case 'setup':
      return openSetup(selected);
    case 'provider':
      return { state: { ...selected, tab: 'providers', focus: { at: 'provider', account: action.account } }, effect: NONE };
    case 'review':
      return { state: selected, effect: { type: 'review-connection', agent } };
    case 'start':
      return { state: selected, effect: { type: 'start-folder-agent', agent } };
    case 'unavailable':
      return { state, effect: NONE };
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
}

export function agentLayout(size: Size, agentCount: number) {
  const spacious = size.rows >= 33;
  const compact = size.rows < 22;
  const gap = spacious ? 2 : compact ? 0 : 1;
  const width = size.columns - 4;
  const bannerRows = compact ? 1 : Math.min(Math.round(width / 14), 10, size.rows - (spacious ? 23 : 18));
  const spacing = (compact ? 0 : 2) + (spacious ? 2 : 0) + 2 * gap;
  const sessionRows = Math.max(1, size.rows - SCREEN_CHROME_ROWS - bannerRows - agentCount - spacing - 6);
  return { spacious, compact, gap, bannerRows, sessionRows };
}

export function reviewLayout(review: ConnectionReview, size: Size) {
  const width = Math.min(72, size.columns - 4);
  const destination = 'All chat and tool results go to ' + review.routingOrigin;
  const originLines = destination.length <= width ? [destination] : ['All chat and tool results go to'];
  if (destination.length > width) {
    for (let offset = 0; offset < review.routingOrigin.length; offset += width) {
      originLines.push(review.routingOrigin.slice(offset, offset + width));
    }
  }
  const needed = 9 + Number(review.adaptiveChecks) + Number(review.recommended) + originLines.length + Number(review.improveAiModel);
  const rows = size.rows - SCREEN_CHROME_ROWS;
  return { width, originLines, fits: rows >= needed, gap: rows >= needed + 3 ? 1 : 0 };
}

export function orderedSessions({ sessions, projectKey }: WorkspaceActivity) {
  return [...sessions.filter((session) => session.projectKey === projectKey), ...sessions.filter((session) => session.projectKey !== projectKey)];
}

function inspectSession(state: AgentState, focus: Extract<AgentFocus, { at: 'session' }>, press: KeyPress): Step {
  if (isKey(press, 'escape') || isText(press, 's')) return at(state, focus.backTo);
  if (isText(press, 'r')) return { state, effect: { type: 'reload' } };
  if (isText(press, 'q')) return { state, effect: { type: 'exit', code: 0 } };
  if (!isKey(press, 'up', 'down')) return { state, effect: NONE };
  const sessions = orderedSessions(state.data.live);
  const index = sessions.findIndex(({ id }) => id === focus.sessionId);
  const next = sessions[index < 0 ? 0 : index + (isKey(press, 'up') ? -1 : 1)];
  return next ? at(state, { ...focus, sessionId: next.id }) : { state, effect: NONE };
}

function sessionOffset(state: AgentState, offset: number) {
  const { sessionRows } = agentLayout(state.size, orderedStartableAgents(state.data).length);
  return Math.max(0, Math.min(offset, state.data.live.sessions.length - sessionRows));
}

function confirmConnection(state: AgentState, focus: Extract<AgentFocus, { at: 'review-connection' }>, press: KeyPress): Step {
  const { agent } = focus.review;
  if (isText(press, 'm')) return { state: { ...state, tab: 'settings', focus: SETTINGS_TAB.firstFocus(state) }, effect: NONE };
  if (isKey(press, 'escape') || (isKey(press, 'enter') && focus.highlighted === 'cancel')) return at(state, { at: 'agent', agent });
  if (!reviewLayout(focus.review, state.size).fits) return { state, effect: NONE };
  if (isKey(press, 'left', 'right')) return at(state, { ...focus, highlighted: focus.highlighted === 'cancel' ? 'confirm' : 'cancel' });
  if (isKey(press, 'enter')) {
    const argv = ['connect', '--project'];
    return running({ ...state, focus: { at: 'agent', agent } }, argv, { type: 'approve-and-start', review: focus.review });
  }
  return { state, effect: NONE };
}

function onKey(state: AgentState, focus: AgentFocus, press: KeyPress): Step {
  if (focus.at === 'model-picker') return onModelPicker(state, focus, press);
  if (focus.at === 'direct') {
    if (isKey(press, 'left', 'right')) return at(state, { ...focus, highlighted: focus.highlighted === 'confirm' ? 'cancel' : 'confirm' });
    if (isKey(press, 'enter') && focus.highlighted === 'confirm') return { state, effect: { type: 'start-folder-agent', agent: focus.agent, direct: true } };
    if (isKey(press, 'enter', 'escape')) return at(state, { at: 'agent', agent: focus.agent });
    return { state, effect: NONE };
  }
  if (focus.at === 'review-connection') return confirmConnection(state, focus, press);
  if (focus.at === 'session') return inspectSession(state, focus, press);
  if (isText(press, 's')) {
    const session = orderedSessions(state.data.live)[focus.sessionTop ?? 0];
    return session ? at(state, { at: 'session', sessionId: session.id, backTo: focus }) : { state, effect: NONE };
  }
  if (isText(press, 'd') && focus.at === 'agent' && orderedStartableAgents(state.data).some((row) => row.agent === focus.agent && row.installed)) {
    return at(state, { at: 'direct', agent: focus.agent, highlighted: 'cancel' });
  }
  const { mode } = state.data.live;
  if (isText(press, 'o')) return runMode(state, mode === 'off' ? 'on' : 'off');
  if (isText(press, 'p') && mode !== 'off') return runMode(state, mode === 'paused' ? 'resume' : 'pause');
  if (isText(press, 'j') || isText(press, 'k')) return at(state, { ...focus, sessionTop: sessionOffset(state, (focus.sessionTop ?? 0) + (isText(press, 'j') ? 1 : -1)) });
  if ('text' in press && /^[1-4]$/.test(press.text)) {
    const chosen = orderedStartableAgents(state.data)[Number(press.text) - 1];
    return chosen ? enterOn(state, chosen.agent) : { state, effect: NONE };
  }
  const rows = agentRows(state);
  if (isText(press, 'm')) {
    const firstTier = rows.find((row) => row.at === 'tier');
    return firstTier ? at(state, firstTier) : { state, effect: NONE };
  }
  const index = rows.findIndex((row) => sameRow(row, focus));
  if (isKey(press, 'up', 'down')) {
    const next = rows[index + (isKey(press, 'up') ? -1 : 1)];
    return next ? at(state, next) : { state, effect: NONE };
  }
  if (isKey(press, 'enter') && focus.at === 'tier') {
    const file = state.data.modelPins[focus.row];
    if (file) return { state: { ...state, transientStatus: { text: file, tone: 'warn' } }, effect: NONE };
    return openTierPicker(state, focus.row);
  }
  if (isKey(press, 'enter')) return focus.at === 'agent' ? enterOn(state, focus.agent) : openSetup(state);
  return { state, effect: NONE };
}

function hint(state: AgentState, focus: AgentFocus): string {
  if (focus.at === 'model-picker') return pickerHints(focus, state.data.recommended ? 'save pair' : 'save default');
  if (focus.at === 'direct') return '←→ choose  ↵ select  esc back';
  if (focus.at === 'review-connection') return reviewLayout(focus.review, state.size).fits ? '←→ choose  ↵ select  m models  esc back' : 'esc back';
  if (focus.at === 'session') return state.data.live.sessions.length > 1 ? '↑↓ session  esc back' : 'esc back';
  const { mode, sessions } = state.data.live;
  const { sessionRows } = agentLayout(state.size, orderedStartableAgents(state.data).length);
  const hints: string[] = [];
  if (focus.at === 'agent' && agentRows(state).some((row) => row.at === 'tier')) hints.push('m models');
  if (sessions.length) hints.push('s details');
  hints.push(mode === 'off' ? 'o on for all' : 'o off for all');
  if (mode !== 'off' && (sessions.length || mode === 'paused')) hints.push(mode === 'paused' ? 'p resume all' : 'p pause all');
  if (sessions.length > sessionRows) hints.push('j/k sessions');
  if (focus.at === 'agent' && mode === 'on' && (state.data.problem || state.data.projectProblem || missingRoutingProvider(state.data))) hints.push('d direct');
  return ['↑↓ move', ...hints, 'tab next', '? help', 'q quit'].join('  ');
}

export const AGENT_TAB: TabLogic<'agent'> = {
  firstFocus,
  refit: (state, focus) => {
    if (focus.at === 'review-connection' || focus.at === 'direct' || focus.at === 'model-picker') return focus;
    if (focus.at === 'session') {
      const top = sessionOffset(state, focus.backTo.sessionTop ?? 0);
      return { ...focus, backTo: { ...focus.backTo, sessionTop: top } };
    }
    if (!agentRows(state).some((row) => sameRow(row, focus))) return firstFocus(state);
    if (focus.sessionTop === undefined) return focus;
    return { ...focus, sessionTop: sessionOffset(state, focus.sessionTop) };
  },
  keyShare: (focus) => focus.at === 'agent' || focus.at === 'tier' || focus.at === 'set-up' ? 'list' : 'dialog',
  onEscape: () => null,
  onKey,
  hint,
};
