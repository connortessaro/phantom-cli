import path from 'node:path';
import { AGENTS, type Agent } from '../agents/command.mts';
import { label } from '../bridge/live.mts';
import type { ConnectionReview } from '../bridge/connection.mts';
import { cut, cutMiddle } from '../core/style.mts';
import { contentTopPadding, SCREEN_CHROME_ROWS, type Size } from './layout.mts';
import { openSetup, orderedStartableAgents } from './agent-tab.mts';
import { Box, Text } from './colors.tsx';
import { Buttons, LEFT_BAR, Notice, Rule } from './parts.tsx';
import { isKey, isText, NONE, running, type KeyPress, type OverviewFocus, type Step, type TabLogic, type TabState } from './state.mts';
import type { WorkspaceActivity, WorkspaceData } from './data.mts';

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
const agentNames = (agents: Agent[]) => agents.map((agent) => AGENTS[agent].name).join(', ');

function connectionEntry(data: WorkspaceData) {
  if (!data.configured) return 'Set up routing';
  if (!installedAgents(data).length || data.live.approvalsUnavailable) return null;
  return data.live.needsReview.length ? 'Review folder agents' : 'Connect an agent';
}

function openConnection(state: OverviewState): Step {
  if (!state.data.configured) return openSetup(state);
  const installed = installedAgents(state.data);
  const first = installed.find(({ agent }) => state.data.live.needsReview.includes(agent)) ?? installed[0];
  return first && !state.data.live.approvalsUnavailable
    ? at(state, { at: 'connect-agent', agent: first.agent })
    : { state, effect: NONE };
}

const connectionWidth = (columns: number) => Math.min(72, columns - 4);

function reviewLayout(review: ConnectionReview, size: Size) {
  const width = connectionWidth(size.columns);
  const originLines: string[] = [];
  for (let offset = 0; offset < review.routingOrigin.length; offset += width) {
    originLines.push(review.routingOrigin.slice(offset, offset + width));
  }
  const rows = size.rows - SCREEN_CHROME_ROWS - contentTopPadding('overview', size);
  const needed = 11 + originLines.length;
  return { width, originLines, fits: rows >= needed, gap: rows >= needed + 3 ? 1 : 0 };
}

function chooseConnection(state: OverviewState, agent: Agent, press: KeyPress): Step {
  if (isKey(press, 'escape')) return at(state, { at: 'sessions', top: 0 });
  if (isKey(press, 'enter')) return { state, effect: { type: 'review-connection', agent } };
  if (!isKey(press, 'up', 'down')) return { state, effect: NONE };
  const rows = installedAgents(state.data);
  const index = rows.findIndex((row) => row.agent === agent);
  const next = rows[index + (isKey(press, 'up') ? -1 : 1)];
  return next ? at(state, { at: 'connect-agent', agent: next.agent }) : { state, effect: NONE };
}

function confirmConnection(state: OverviewState, focus: Extract<OverviewFocus, { at: 'review-connection' }>, press: KeyPress): Step {
  if (isKey(press, 'escape') || (isKey(press, 'enter') && focus.highlighted === 'cancel')) {
    return at(state, { at: 'connect-agent', agent: focus.review.agent });
  }
  if (isKey(press, 'left', 'right') && reviewLayout(focus.review, state.size).fits) {
    return at(state, { ...focus, highlighted: focus.highlighted === 'cancel' ? 'confirm' : 'cancel' });
  }
  if (isKey(press, 'enter') && reviewLayout(focus.review, state.size).fits) {
    const argv = ['connect', focus.review.agent];
    return running({ ...state, focus: { at: 'sessions', top: 0 } }, argv, { type: 'approve-connection', review: focus.review });
  }
  return { state, effect: NONE };
}

export const OVERVIEW_TAB: TabLogic<'overview'> = {
  firstFocus: () => ({ at: 'sessions', top: 0 }),
  refit: ({ size, data }, focus) => focus.at === 'sessions' ? { ...focus, top: sessionOffset(focus.top, size, data.live.sessions.length) } : focus,
  keyShare: (focus) => focus.at === 'sessions' ? 'list' : 'dialog',
  onEscape: () => null,
  onKey: (state, focus, press) => {
    if (focus.at === 'connect-agent') return chooseConnection(state, focus.agent, press);
    if (focus.at === 'review-connection') return confirmConnection(state, focus, press);
    if (isKey(press, 'enter')) return openConnection(state);
    const { mode, sessions } = state.data.live;
    if (isKey(press, 'up', 'down')) {
      const top = sessionOffset(focus.top + (isKey(press, 'up') ? -1 : 1), state.size, sessions.length);
      return { state: { ...state, focus: { ...focus, top } }, effect: NONE };
    }
    const action = isText(press, 'o')
      ? mode === 'off' ? 'on' : 'off'
      : isText(press, 'p') && mode !== 'off'
        ? mode === 'paused' ? 'resume' : 'pause'
        : null;
    if (!action) return { state, effect: NONE };
    const argv = [action, '--table'];
    return running(state, argv, { type: 'run', argv });
  },
  hint: ({ data, size }, focus) => {
    if (focus.at === 'connect-agent') return '↑↓ select  ↵ review  esc back';
    if (focus.at === 'review-connection') return reviewLayout(focus.review, size).fits ? '←→ choose  ↵ select  esc back' : 'esc back';
    const { mode, sessions } = data.live;
    const hints = [mode === 'off' ? 'o turn on' : 'o turn off'];
    if (data.live.approvedHere.length && connectionEntry(data)) hints.push('↵ folder agents');
    if (mode !== 'off') hints.push(mode === 'paused' ? 'p resume' : 'p pause');
    if (sessions.length > visibleSessions(size)) hints.push('↑↓ scroll');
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
  const budget = frontierLimit === null ? '' : `  ·  Frontier ${frontierAttempts}/${frontierLimit}`;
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
      <Text bold>Connect an agent</Text>
      <Rule width={width} indent={0} />
      {installedAgents(data).map(({ agent, name }) => {
        const focused = agent === selected;
        const approved = data.live.approvedHere.includes(agent);
        const status = approved ? 'Approved here'
          : data.live.needsReview.includes(agent) ? 'Review needed'
          : focused ? '↵ Review' : '';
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
    ['Frontier cap', review.frontierLimit === null ? 'Unlimited' : `${review.frontierLimit} attempts per launch`],
  ];
  return (
    <Box flexDirection="column" marginX={2} width={width}>
      <Text bold wrap="truncate-end">Connect {agent} to {projectName}</Text>
      <Text color="muted" wrap="truncate-middle">{cutMiddle(label(review.project), width)}</Text>
      <Box flexDirection="column" marginTop={gap}>
        <Rule width={width} label="Models" indent={0} />
        {models.map(([name, value]) => (
          <Text key={name} wrap="truncate-middle"><Text color="muted">{name.padEnd(14)}</Text>{cutMiddle(value, width - 14)}</Text>
        ))}
      </Box>
      <Box flexDirection="column" marginTop={gap}>
        <Rule width={width} label="Data and billing" indent={0} />
        <Text>Message history and tool results go to</Text>
        {originLines.map((line, index) => <Text key={index} color="command">{line}</Text>)}
        <Text>Both models may incur charges.</Text>
        <Text color={review.improveAiModel ? 'warn' : 'muted'}>{review.improveAiModel ? 'Improve AI model can share prompts and answers.' : 'Improve AI model is off.'}</Text>
      </Box>
      <Box marginTop={gap}>
        <Buttons focused={highlighted} buttons={[{ value: 'cancel', label: 'Cancel' }, { value: 'confirm', label: `Connect ${agent}` }]} />
      </Box>
    </Box>
  );
}

export function OverviewTab({ state, width }: { state: TabState<'overview'>; width: number }) {
  const { configured, live, providers } = state.data;
  if (state.focus.at === 'connect-agent') return <FolderAgents data={state.data} selected={state.focus.agent} columns={width} />;
  if (state.focus.at === 'review-connection') return <ReviewConnection review={state.focus.review} size={state.size} highlighted={state.focus.highlighted} />;
  const { mode, sessions, approvedHere, needsReview, approvalsUnavailable } = live;
  const readyProviders = providers.filter((provider) => provider.state.ready).map((provider) => label(provider.label));
  const entry = connectionEntry(state.data);
  const pending = sessions.reduce((sum, session) => sum + session.pending, 0);
  const completed = sessions.reduce((sum, session) => sum + session.completed, 0);
  const failed = sessions.reduce((sum, session) => sum + session.failed, 0);
  const tone = mode === 'on' ? 'accent' : 'warn';
  const status = mode === 'off' ? 'OFF' : mode === 'paused' ? 'PAUSED' : pending > 0 ? 'ROUTING' : 'ON';
  const description = mode === 'off' ? 'New shell launches run directly.'
    : mode === 'paused' ? 'New routed requests are paused.'
    : pending > 0 ? 'PHANTOM is handling requests.' : 'Waiting for routed requests.';
  const folderStatus = approvalsUnavailable ? 'Couldn’t read folder connections. Try phantom doctor.'
    : needsReview.length ? 'Review again  ·  ' + agentNames(needsReview)
    : approvedHere.length ? 'Approved here  ·  ' + agentNames(approvedHere)
    : 'No agents approved in this folder.';
  const instruction = !configured
    ? readyProviders.length ? 'Provider access found  ·  ' + readyProviders.join(', ') : 'Connect a provider, then choose models.'
    : approvedHere.length ? 'Run eval "$(phantom shell)" in your Bash or Zsh shell.'
    : installedAgents(state.data).length ? 'Approve your usual agent for this folder.' : 'Install Codex, Claude Code, OpenCode or pi.';
  const top = state.focus.at === 'sessions' ? state.focus.top : 0;
  const visible = sessions.slice(top, top + visibleSessions(state.size));
  return (
    <Box flexDirection="column" paddingX={2}>
      <Box flexDirection="column" borderStyle="round" borderColor={tone} paddingX={1}>
        <Text wrap="truncate-end"><Text bold color={tone}>{status}</Text>  {description}</Text>
        <Text color="muted" wrap="truncate-end">{pending} in flight  ·  {completed} completed  ·  {failed} failed</Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        <Text wrap="truncate-end">{configured ? folderStatus : instruction}</Text>
        {entry && !approvedHere.length
          ? <Text bold color="accent" wrap="truncate-end">↵ {entry}</Text>
          : <Text color="muted" wrap="truncate-end">{instruction}</Text>}
      </Box>
      <Box marginTop={1}>
        <Text color="muted" bold>LIVE SESSIONS  {sessions.length}</Text>
        {visible.length < sessions.length ? <Text color="muted">  ·  {top + 1}–{top + visible.length} of {sessions.length}</Text> : null}
      </Box>
      {visible.length
        ? visible.map((session) => <SessionRow key={session.id} session={session} mode={mode} width={width - 4} />)
        : <Text color="muted">No routed sessions running.</Text>}
    </Box>
  );
}
