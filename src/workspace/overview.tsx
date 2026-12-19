import path from 'node:path';
import { AGENTS, type Agent } from '../agents/command.mts';
import { label } from '../bridge/live.mts';
import type { ConnectionReview } from '../bridge/connection.mts';
import { cut, cutMiddle } from '../core/style.mts';
import { contentTopPadding, SCREEN_CHROME_ROWS, type Size } from './layout.mts';
import { providerOfTarget, type WorkspaceActivity, type WorkspaceData } from './data.mts';
import { openSetup, orderedStartableAgents } from './agent-tab.mts';
import { PROVIDERS_TAB } from './providers-tab.mts';
import { Box, Text } from './colors.tsx';
import { Buttons, LEFT_BAR, Notice, Rule } from './parts.tsx';
import { isKey, isText, NONE, running, type KeyPress, type OverviewFocus, type Step, type TabLogic, type TabState } from './state.mts';

function visibleSessions(size: Size) {
  const available = size.rows - SCREEN_CHROME_ROWS - contentTopPadding('overview', size) - 9;
  return Math.max(1, Math.floor(available / 3));
}

function sessionOffset(top: number, size: Size, count: number) {
  return Math.max(0, Math.min(top, count - visibleSessions(size)));
}

type OverviewState = TabState<'overview'>;

const at = (state: OverviewState, focus: OverviewFocus): Step => ({ state: { ...state, focus }, effect: NONE });
const installedAgents = (data: WorkspaceData) => orderedStartableAgents(data).filter((row) => row.installed);
type HomeAction =
  | { kind: 'mode'; command: 'on' | 'resume' | 'off'; label: string }
  | { kind: 'pick'; label: string }
  | { kind: 'setup'; label: string }
  | { kind: 'provider'; account: string; label: string }
  | { kind: 'review' | 'start'; agent: Agent; label: string };

function agentFor(state: OverviewState): Agent | undefined {
  const installed = installedAgents(state.data).map((row) => row.agent);
  const { projectKey, sessions, approvedHere, needsReview } = state.data.live;
  const active = sessions.find((session) => session.projectKey === projectKey && !session.disconnected)?.agent;
  return [state.folderAgent, active, ...approvedHere, ...needsReview, installed.length === 1 ? installed[0] : undefined]
    .find((agent) => agent && installed.includes(agent));
}

function home(state: OverviewState) {
  const { data } = state;
  const agent = agentFor(state);
  const { mode, projectKey, sessions, approvedHere, needsReview, approvalsUnavailable } = data.live;
  const folderSessions = sessions.filter((session) => session.projectKey === projectKey && session.agent === agent && !session.disconnected);
  const pending = folderSessions.reduce((total, session) => total + session.pending, 0);
  const active = folderSessions.some((session) => session.last !== null);
  const primarySession = folderSessions.length === 1 ? folderSessions[0] : undefined;
  const remainingSessions = primarySession ? sessions.filter((session) => session.id !== primarySession.id) : sessions;
  let action: HomeAction | null;
  let status: string;
  if (mode === 'off' || mode === 'paused') {
    status = mode === 'off' ? 'OFF' : 'PAUSED';
    action = { kind: 'mode', command: mode === 'off' ? 'on' : 'resume', label: mode === 'off' ? 'Turn routing on' : 'Resume routing' };
  } else if (folderSessions.length) {
    status = pending ? 'ROUTING' : active ? 'CONNECTED' : 'WAITING FOR REQUEST';
    action = { kind: 'mode', command: 'off', label: 'Turn routing off' };
  } else if (!installedAgents(data).length || approvalsUnavailable) {
    status = approvalsUnavailable ? 'CHECK STATE FOLDER' : 'NO AGENT FOUND';
    action = null;
  } else if (!agent) {
    status = 'SETUP NEEDED';
    action = { kind: 'pick', label: 'Choose an agent' };
  } else if (!data.configured) {
    status = 'SETUP NEEDED';
    action = { kind: 'setup', label: data.providers.some((provider) => provider.state.ready) ? 'Choose models' : 'Connect provider' };
  } else {
    const missing = [data.saved.standard, data.saved.frontier]
      .map((target) => providerOfTarget(target, data.providers))
      .find((provider) => provider && !provider.state.ready);
    if (missing) {
      status = 'PROVIDER SIGN-IN NEEDED';
      action = { kind: 'provider', account: missing.name, label: `Connect ${label(missing.label)}` };
    } else if (approvedHere.includes(agent)) {
      status = 'READY';
      action = { kind: 'start', agent, label: `Start ${AGENTS[agent].name}` };
    } else {
      const stale = needsReview.includes(agent);
      status = stale ? 'REVIEW NEEDED' : 'SETUP NEEDED';
      action = { kind: 'review', agent, label: stale ? 'Review changes' : 'Review connection' };
    }
  }
  return { agent, status, action, pending, primarySession, remainingSessions };
}

function runMode(state: OverviewState, action: string) {
  const argv = [action, '--table'];
  return running(state, argv, { type: 'run', argv });
}

function openAgentPicker(state: OverviewState): Step {
  const installed = installedAgents(state.data);
  const first = agentFor(state) ?? installed[0]?.agent;
  return first ? at(state, { at: 'connect-agent', agent: first }) : { state, effect: NONE };
}

function activate(state: OverviewState): Step {
  const { agent, action } = home(state);
  const selected = { ...state, folderAgent: agent };
  switch (action?.kind) {
    case 'mode':
      return runMode(selected, action.command);
    case 'pick':
      return openAgentPicker(selected);
    case 'setup':
      return selected.data.providers.some((provider) => provider.state.ready)
        ? openSetup(selected)
        : { state: { ...selected, tab: 'providers', focus: PROVIDERS_TAB.firstFocus(selected) }, effect: NONE };
    case 'provider':
      return { state: { ...selected, tab: 'providers', focus: { at: 'provider', account: action.account } }, effect: NONE };
    case 'review':
      return { state: selected, effect: { type: 'review-connection', agent: action.agent } };
    case 'start':
      return { state: selected, effect: { type: 'start-folder-agent', agent: action.agent } };
    default:
      return { state, effect: NONE };
  }
}

const connectionWidth = (columns: number) => Math.min(72, columns - 4);

function reviewLayout(review: ConnectionReview, size: Size) {
  const width = connectionWidth(size.columns);
  const originLines: string[] = [];
  for (let offset = 0; offset < review.routingOrigin.length; offset += width) {
    originLines.push(review.routingOrigin.slice(offset, offset + width));
  }
  const rows = size.rows - SCREEN_CHROME_ROWS - contentTopPadding('overview', size);
  const needed = 9 + originLines.length + Number(review.improveAiModel);
  return { width, originLines, fits: rows >= needed, gap: rows >= needed + 3 ? 1 : 0 };
}

function chooseConnection(state: OverviewState, agent: Agent, press: KeyPress): Step {
  if (isKey(press, 'escape')) return at(state, { at: 'sessions', top: 0 });
  if (isKey(press, 'enter')) {
    const selected: OverviewState = { ...state, folderAgent: agent, focus: { at: 'sessions', top: 0 } };
    return state.data.live.mode === 'on' ? activate(selected) : { state: selected, effect: NONE };
  }
  if (!isKey(press, 'up', 'down')) return { state, effect: NONE };
  const rows = installedAgents(state.data);
  const index = rows.findIndex((row) => row.agent === agent);
  const next = rows[index + (isKey(press, 'up') ? -1 : 1)];
  return next ? at(state, { at: 'connect-agent', agent: next.agent }) : { state, effect: NONE };
}

function confirmConnection(state: OverviewState, focus: Extract<OverviewFocus, { at: 'review-connection' }>, press: KeyPress): Step {
  if (isKey(press, 'escape') || (isKey(press, 'enter') && focus.highlighted === 'cancel')) {
    return at(state, { at: 'sessions', top: 0 });
  }
  const fits = reviewLayout(focus.review, state.size).fits;
  if (isKey(press, 'up', 'down') && fits) {
    const current = focus.review.frontierLimit;
    const choices = [...new Set([0, 1, 3, 5, 10, current ?? 0])].sort((a, b) => a - b);
    const limits = [...choices, null];
    const index = limits.indexOf(current) + (isKey(press, 'up') ? 1 : -1);
    const frontierLimit = limits[Math.max(0, Math.min(index, limits.length - 1))];
    return at(state, { ...focus, review: { ...focus.review, frontierLimit } });
  }
  if (isKey(press, 'left', 'right') && fits) {
    return at(state, { ...focus, highlighted: focus.highlighted === 'cancel' ? 'confirm' : 'cancel' });
  }
  if (isKey(press, 'enter') && fits) {
    const argv = ['connect', focus.review.agent];
    return running({ ...state, focus: { at: 'sessions', top: 0 } }, argv, { type: 'approve-and-start', review: focus.review });
  }
  return { state, effect: NONE };
}

export const OVERVIEW_TAB: TabLogic<'overview'> = {
  firstFocus: () => ({ at: 'sessions', top: 0 }),
  refit: (state, focus) => focus.at === 'sessions' ? { ...focus, top: sessionOffset(focus.top, state.size, home(state).remainingSessions.length) } : focus,
  keyShare: (focus) => focus.at === 'sessions' ? 'list' : 'dialog',
  onEscape: () => null,
  onKey: (state, focus, press) => {
    if (focus.at === 'connect-agent') return chooseConnection(state, focus.agent, press);
    if (focus.at === 'review-connection') return confirmConnection(state, focus, press);
    if (isKey(press, 'enter')) return activate(state);
    if (isText(press, 'a') && state.data.live.mode === 'on') return openAgentPicker(state);
    const agent = agentFor(state);
    if (isText(press, 'b') && agent && state.data.live.approvedHere.includes(agent) && state.data.live.mode === 'on') {
      return { state, effect: { type: 'review-connection', agent } };
    }
    const { mode } = state.data.live;
    if (isKey(press, 'up', 'down')) {
      const top = sessionOffset(focus.top + (isKey(press, 'up') ? -1 : 1), state.size, home(state).remainingSessions.length);
      return { state: { ...state, focus: { ...focus, top } }, effect: NONE };
    }
    const action = isText(press, 'o')
      ? mode === 'off' ? 'on' : 'off'
      : isText(press, 'p') && mode !== 'off'
        ? mode === 'paused' ? 'resume' : 'pause'
        : null;
    return action ? runMode(state, action) : { state, effect: NONE };
  },
  hint: (state, focus) => {
    const { data, size } = state;
    if (focus.at === 'connect-agent') return '↑↓ select  ↵ continue  esc back';
    if (focus.at === 'review-connection') return reviewLayout(focus.review, size).fits ? '↑↓ limit  ←→ choose  ↵ select  esc back' : 'esc back';
    const { mode, sessions, approvedHere } = data.live;
    const { agent, remainingSessions } = home(state);
    const hints = [mode === 'off' ? 'o turn on' : 'o turn off'];
    if (mode !== 'off' && (sessions.length || mode === 'paused')) hints.push(mode === 'paused' ? 'p resume' : 'p pause');
    if (mode === 'on' && installedAgents(data).length > 1 && agent) hints.push('a agent');
    if (agent && approvedHere.includes(agent) && mode === 'on') hints.push('b limit');
    if (remainingSessions.length > visibleSessions(size)) hints.push('↑↓ scroll');
    return [...hints, 'tab next', '? help', 'q quit'].join('  ');
  },
};

type Session = WorkspaceActivity['sessions'][number];

function SessionRow({ session, mode, width }: { session: Session; mode: WorkspaceActivity['mode']; width: number }) {
  const { agent, id, project, last, pending, disconnected, frontierLimit, frontierAttempts } = session;
  const heading = [AGENTS[agent].name, project, id.slice(0, 6)].join('  ·  ');
  const detail = disconnected ? 'Disconnected. Relaunch this agent.'
    : pending > 0 ? `${mode === 'on' ? 'Routing' : 'Finishing'} ${pending} ${pending === 1 ? 'request' : 'requests'}`
    : mode === 'off' ? 'Off'
    : mode === 'paused' ? 'Paused'
    : last ? `${last.outcome === 'ok' ? 'Last routed' : 'Failed'}  ·  ${last.tier}  ·  ${last.model}` : 'Waiting for first request';
  const budget = frontierLimit === null ? '' : frontierLimit === 0 ? '  ·  Frontier off' : `  ·  Frontier ${frontierAttempts}/${frontierLimit}`;
  const reason = !disconnected && pending === 0 && mode === 'on' ? last?.reason : null;
  return (
    <Box flexDirection="column" borderStyle={LEFT_BAR} borderTop={false} borderRight={false} borderBottom={false} borderColor={pending ? 'accent' : 'line'} paddingLeft={1}>
      <Text bold>{cut(heading, width - 2)}</Text>
      <Text color={pending ? 'accent' : disconnected ? 'warn' : 'text'}>{cut(detail + budget, width - 2)}</Text>
      <Text color="muted">{cut(reason || `${session.completed} completed  ·  ${session.failed} failed`, width - 2)}</Text>
    </Box>
  );
}

function FolderAgents({ data, selected, columns }: { data: WorkspaceData; selected: Agent; columns: number }) {
  const width = Math.min(52, connectionWidth(columns));
  return (
    <Box flexDirection="column" marginX={2} width={width}>
      <Text bold>{data.live.projectName} / Choose an agent</Text>
      <Rule width={width} indent={0} />
      {installedAgents(data).map(({ agent, name }) => {
        const focused = agent === selected;
        const approved = data.live.approvedHere.includes(agent);
        const status = approved ? 'Approved here'
          : data.live.needsReview.includes(agent) ? 'Review needed'
          : focused ? '↵ Continue' : '';
        return (
          <Box key={agent} paddingX={1} justifyContent="space-between" backgroundColor={focused ? 'selected' : undefined}>
            <Text bold={focused} color={focused ? 'accentBright' : 'text'}>{focused ? '▸ ' : '  '}{name}</Text>
            <Text color={focused ? 'accentBright' : 'muted'}>{status}</Text>
          </Box>
        );
      })}
    </Box>
  );
}

function ReviewConnection({ review, size, highlighted }: { review: ConnectionReview; size: Size; highlighted: string }) {
  const agent = AGENTS[review.agent].name;
  const projectName = label(path.basename(review.project) || review.project);
  const { width, originLines, fits, gap } = reviewLayout(review, size);
  if (!fits) {
    return (
      <Notice title={`Review ${agent}`} color="warn">
        <Text>Enlarge the terminal to read the full review.</Text>
        <Text color="muted">You can also run phantom connect {review.agent}.</Text>
      </Notice>
    );
  }
  const models = [
    ['Standard', review.standard],
    ['Frontier', review.frontier],
  ];
  return (
    <Box flexDirection="column" marginX={2} width={width}>
      <Text bold wrap="truncate-end">Connect {agent} to {projectName}</Text>
      <Text color="muted" wrap="truncate-middle">{cutMiddle(label(review.project), width)}</Text>
      <Rule width={width} indent={0} />
      <Box flexDirection="column">
        {models.map(([name, value]) => (
          <Text key={name} wrap="truncate-middle"><Text color="muted">{name.padEnd(14)}</Text>{cutMiddle(value, width - 14)}</Text>
        ))}
        <Text><Text color="muted">{'Frontier cap'.padEnd(14)}</Text><Text color="accentBright">[ {review.frontierLimit === null ? 'Unlimited' : review.frontierLimit} ]</Text> per launch  <Text color="muted">↑↓</Text></Text>
      </Box>
      <Box flexDirection="column" marginTop={gap}>
        <Text>Chat and tool results go to</Text>
        {originLines.map((line, index) => <Text key={index} color="command">{line}</Text>)}
        <Text color="muted">Your providers bill for model calls.</Text>
        {review.improveAiModel ? <Text color="warn">Improve AI model can share prompts and answers.</Text> : null}
      </Box>
      <Box marginTop={gap}>
        <Buttons focused={highlighted} buttons={[{ value: 'cancel', label: 'Cancel' }, { value: 'confirm', label: 'Approve & start' }]} />
      </Box>
    </Box>
  );
}

export function OverviewTab({ state, width }: { state: OverviewState; width: number }) {
  const { live } = state.data;
  if (state.focus.at === 'connect-agent') return <FolderAgents data={state.data} selected={state.focus.agent} columns={width} />;
  if (state.focus.at === 'review-connection') return <ReviewConnection review={state.focus.review} size={state.size} highlighted={state.focus.highlighted} />;
  const { agent, status, action, pending, primarySession, remainingSessions } = home(state);
  const title = [live.projectName, agent && AGENTS[agent].name].filter(Boolean).join(' / ');
  const tone = live.mode === 'on' && (status === 'READY' || status === 'CONNECTED' || status === 'ROUTING') ? 'accent' : 'warn';
  const inFlight = live.mode === 'on' ? pending : live.sessions.reduce((total, session) => total + session.pending, 0);
  const top = state.focus.at === 'sessions' ? state.focus.top : 0;
  const visible = remainingSessions.slice(top, top + visibleSessions(state.size));
  const last = primarySession?.last;
  const panelWidth = connectionWidth(width);
  return (
    <Box flexDirection="column" paddingX={2}>
      <Box flexDirection="column" width={panelWidth}>
        <Box justifyContent="space-between" gap={2}>
          <Text bold wrap="truncate-middle">{cutMiddle(title, panelWidth - status.length - 3)}</Text>
          <Text color={tone} bold>{status}</Text>
        </Box>
        <Rule width={panelWidth} indent={0} />
        {inFlight ? <Text color="muted">{inFlight} {live.mode === 'on' ? 'in flight' : 'finishing'}</Text> : null}
        {last && live.mode === 'on' ? (
          <Text color={last.outcome === 'ok' ? 'muted' : 'warn'} wrap="truncate-end">
            {last.outcome === 'ok' ? 'Last routed' : 'Last request failed'}  ·  {last.tier} / {last.model}
          </Text>
        ) : null}
        {action ? (
          <Box marginTop={1} flexDirection="column">
            <Buttons focused="primary" buttons={[{ value: 'primary', label: cut(action.label, panelWidth - 9) + ' ↵' }]} />
          </Box>
        ) : null}
        {live.approvalsUnavailable ? <Text color="muted">Run phantom doctor.</Text> : null}
        {!live.approvalsUnavailable && !installedAgents(state.data).length ? <Text color="muted">Install Codex, Claude Code, OpenCode or pi.</Text> : null}
      </Box>
      {visible.length ? (
        <Box flexDirection="column" marginTop={1}>
          <Box>
            <Text color="muted" bold>{primarySession ? 'OTHER SESSIONS' : 'LIVE SESSIONS'}  {remainingSessions.length}</Text>
            {visible.length < remainingSessions.length ? <Text color="muted">  ·  {top + 1}–{top + visible.length} of {remainingSessions.length}</Text> : null}
          </Box>
          {visible.map((session) => <SessionRow key={session.id} session={session} mode={live.mode} width={width - 4} />)}
        </Box>
      ) : null}
    </Box>
  );
}
