import path from 'node:path';
import { AGENTS } from '../agents/command.mts';
import type { ConnectionReview } from '../bridge/connection.mts';
import { label } from '../bridge/live.mts';
import { accountStillNeeds } from '../cli/accounts.mts';
import { wordmark } from '../core/brand.mts';
import { TIERS, type Tier } from '../local/config.mts';
import { Box, Text, type ExactColor } from './colors.tsx';
import { FRONTIER_USE, providerOfTarget, type WorkspaceActivity, type WorkspaceData } from './data.mts';
import { cut, cutMiddle } from '../core/style.mts';
import { Buttons, Notice, Rule } from './parts.tsx';
import { agentLayout, agentRowAction, missingRoutingProvider, orderedSessions, orderedStartableAgents, reviewLayout } from './agent-tab.mts';
import { ModelPicker } from './model-picker.tsx';
import type { Size } from './layout.mts';
import type { TabState } from './state.mts';

const WORDMARK_TOP_RGB = [0xb8, 0xff, 0xe4] as const;
const WORDMARK_BOTTOM_RGB = [0x1f, 0xc9, 0x8f] as const;
const TIER_LABEL_WIDTH = 10;
const TIER_DOT_WIDTH = 2;

function gradientColor(row: number, rowCount: number): ExactColor {
  const progress = rowCount <= 1 ? 0 : row / (rowCount - 1);
  const channel = (index: 0 | 1 | 2) => Math.round(WORDMARK_TOP_RGB[index] + (WORDMARK_BOTTOM_RGB[index] - WORDMARK_TOP_RGB[index]) * progress).toString(16).padStart(2, '0');
  return `#${channel(0)}${channel(1)}${channel(2)}`;
}

function Wordmark({ columns, rows }: { columns: number; rows: number }) {
  return (
    <Box flexDirection="column">
      {wordmark(columns, rows).map((line, index) => (
        <Text key={index} color={gradientColor(index, rows)}>{line}</Text>
      ))}
    </Box>
  );
}

function tierNeeds(data: WorkspaceData, tier: Tier): string | null {
  const provider = providerOfTarget(data.routing[tier], data.providers);
  return provider ? accountStillNeeds(provider) : 'unavailable';
}

function AgentLauncher({ data, focused, width }: { data: WorkspaceData; focused: string | null; width: number }) {
  const ordered = orderedStartableAgents(data);
  return (
    <Box flexDirection="column" width={width}>
      {ordered.map((agent, index) => {
        const selected = agent.agent === focused;
        const { live } = data;
        const action = agentRowAction(data, agent);
        const status = live.approvedHere.length < ordered.length && live.approvedHere.includes(agent.agent) ? 'Approved here'
          : live.needsReview.length < ordered.length && live.needsReview.includes(agent.agent) ? 'Review needed'
          : data.lastRun?.agent === agent.agent ? `last used ${data.lastRun.ago}` : '';
        const actionLabel = cut(action.label, Math.max(14, Math.min(28, width - 25)));
        return (
          <Box key={agent.agent} backgroundColor={selected ? 'selected' : undefined} justifyContent="space-between" width={width}>
            <Text>
              <Text bold color="accent">{selected ? ' ▸ ' : '   '}</Text>
              <Text color={selected ? 'accent' : 'muted'}>{`${index + 1}   `}</Text>
              <Text bold={selected} color={!agent.installed ? 'muted' : selected ? 'accentBright' : 'text'}>{agent.name.padEnd(15)}</Text>
              {width >= 70 && status ? <Text color="muted">{status}</Text> : null}
            </Text>
            <Text bold={selected} color={selected && agent.installed ? 'accent' : 'muted'}>
              {action.kind === 'unavailable' ? (!agent.installed || selected ? actionLabel + '  ' : '') : selected ? `${actionLabel} ↵  ` : ''}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}

function tierNote(data: WorkspaceData, tier: Tier): string {
  const needs = tierNeeds(data, tier);
  return needs ? `! ${needs}` : '';
}

function TierRows({ data, focused, width }: { data: WorkspaceData; focused: Tier | null; width: number }) {
  const room = width - TIER_DOT_WIDTH - TIER_LABEL_WIDTH - 2;
  return (
    <Box flexDirection="column" width={width}>
      {TIERS.map((tier) => {
        const selected = focused === tier;
        const figure = data.figures.tiers[tier];
        const note = tierNote(data, tier);
        const pin = data.modelPins[tier];
        const action = pin ? (note ? '' : pin) : selected ? 'Change ↵  ' : '';
        const suffixWidth = note.length + action.length + (note && action ? 2 : 0);
        const modelWidth = room - suffixWidth;
        const detail = figure.value.length + figure.detail.length + (suffixWidth ? 2 : 0) <= modelWidth ? figure.detail : '';
        return (
          <Box key={tier} backgroundColor={selected ? 'selected' : undefined} justifyContent="space-between" width={width}>
            <Text>
              <Text bold color={tier === 'standard' ? 'accent' : 'accentBright'}>{selected ? '▸ ' : '● '}</Text>
              <Text bold={selected} color={selected ? 'accentBright' : 'muted'}>{figure.label.padEnd(TIER_LABEL_WIDTH)}</Text>
              <Text bold>{cutMiddle(figure.value, modelWidth)}</Text>
            </Text>
            <Text>
              <Text color="muted">{detail}</Text>
              {note ? <Text bold color="warn">{`${detail ? '  ' : ''}${note}`}</Text> : null}
              {action ? <Text bold={selected} color={selected ? 'accent' : 'muted'}>{`${detail || note ? '  ' : ''}${action}`}</Text> : null}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}

const STAT_SEPARATOR = '   │   ';

function StatsLine({ data, width }: { data: WorkspaceData; width: number }) {
  const all = data.figures.stats;
  const lengthOf = (list: typeof all) => list.reduce((sum, figure) => sum + figure.value.length + 1 + figure.label.length, 0) + STAT_SEPARATOR.length * (list.length - 1);
  const shown = [...all];
  while (shown.length > 1 && lengthOf(shown) > width) shown.pop();
  return (
    <Text>
      {shown.map((figure, index) => (
        <Text key={figure.label}>
          <Text bold color="accentBright">{figure.value}</Text>
          <Text color="muted">{` ${figure.label.toUpperCase()}`}</Text>
          {index < shown.length - 1 ? <Text color="accentDeep">{STAT_SEPARATOR}</Text> : null}
        </Text>
      ))}
    </Text>
  );
}

function SetupPrompt({ data, focused, hasProvider }: { data: WorkspaceData; focused: boolean; hasProvider: boolean }) {
  return (
    <Box flexDirection="column">
      <Text color={data.problem ? 'warn' : 'muted'} wrap="truncate">
        {data.problem ?? (hasProvider ? 'Pick a model for each tier to start agents.' : 'Connect a provider to get started.')}
      </Text>
      <Text color="accent" bold>{focused ? '▸ ' : '  '}{hasProvider && !data.problem ? 'Open Settings' : 'Open Providers'}  ↵</Text>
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
        <Text color="muted">You can also run phantom connect --project.</Text>
      </Notice>
    );
  }
  const models = [
    ['Standard', review.standard],
    ['Frontier', review.frontier],
  ];
  return (
    <Box flexDirection="column" marginX={2} width={width}>
      <Text bold wrap="truncate-end">Start {agent} in {projectName}</Text>
      <Text color="muted" wrap="truncate-middle">{cutMiddle(label(review.project), width)}</Text>
      <Text color="accent">All agents · this project and its subfolders</Text>
      <Text color="muted">Frontier use  {FRONTIER_USE[review.sensitivity]}</Text>
      {review.recommended ? <Text color="warn">Save these models as your defaults</Text> : null}
      <Box flexDirection="column">
        {models.map(([name, value]) => (
          <Text key={name} wrap="truncate-middle"><Text color="muted">{name.padEnd(14)}</Text>{cutMiddle(value, width - 14)}</Text>
        ))}
      </Box>
      <Box flexDirection="column" marginTop={gap}>
        {originLines.map((line, index) => <Text key={index} color="command">{line}</Text>)}
        <Text color="muted">Claude, Codex, OpenCode &amp; Pi workers may use Frontier.</Text>
        <Text color="muted">Parallel calls can cost more.</Text>
        {review.adaptiveChecks ? <Text color="muted">Learns locally. Repeated failed checks favor Frontier.</Text> : null}
        {review.improveAiModel ? <Text color="warn">Improve AI model can share prompts and answers.</Text> : null}
      </Box>
      <Box marginTop={gap}>
        <Buttons focused={highlighted} buttons={[{ value: 'cancel', label: 'Cancel' }, { value: 'confirm', label: 'Approve & start' }]} />
      </Box>
    </Box>
  );
}

function RoutingStatus({ data, width }: { data: WorkspaceData; width: number }) {
  const { live } = data;
  const here = live.sessions.filter((session) => session.projectKey === live.projectKey && !session.disconnected);
  const pending = here.reduce((total, session) => total + session.pending, 0);
  const attention = data.retiredProvider || live.needsReview.length > 0 || data.problem || data.projectProblem || live.approvalsUnavailable || missingRoutingProvider(data)
    || here.some((session) => session.lastBlocked || (session.last && session.last.outcome !== 'ok'));
  const allApproved = live.approvedHere.length > 0 && live.approvedHere.length === orderedStartableAgents(data).length;
  const project = live.projectName + (allApproved ? ' · All agents' : '');
  const status = live.mode !== 'on'
    ? (live.mode === 'paused' ? 'Paused' : 'Off') + ' · all projects' + (pending ? ` · ${pending} finishing` : '')
    : pending ? `Routing · ${pending} in flight` : attention ? 'Attention' : !data.configured || !live.approvedHere.length && !here.length ? 'Setup needed' : 'Ready';
  return (
    <Box justifyContent="space-between" width={width}>
      <Text bold>{cutMiddle(project, width - status.length - 3)}</Text>
      <Text bold color={(pending && live.mode === 'on') || status === 'Ready' ? 'accent' : 'warn'}>{status}</Text>
    </Box>
  );
}

type LiveSession = WorkspaceActivity['sessions'][number];

export function sessionStatus(session: LiveSession, mode: WorkspaceActivity['mode']) {
  if (session.disconnected) return 'Disconnected · Relaunch';
  if (session.pending) return `${mode === 'on' ? 'Routing' : 'Finishing'} ${session.pending} ${session.pending === 1 ? 'request' : 'requests'}`;
  if (mode === 'off') return 'Off';
  if (mode === 'paused') return 'Paused';
  if (session.lastBlocked) return 'Request blocked';
  if (!session.last) return 'Waiting for first request';
  return session.last.outcome === 'ok' ? 'Idle' : 'Request failed';
}

export function SessionDetails({ live, id, width }: { live: WorkspaceActivity; id: string; width: number }) {
  const sessions = orderedSessions(live);
  const index = sessions.findIndex((session) => session.id === id);
  const session = sessions[index];
  const heading = session ? `SESSION ${index + 1} OF ${sessions.length}` : 'SESSION ENDED';
  if (!session) return <Rule width={width} label={heading} />;
  const last = session.last;
  const explanation = session.lastBlocked ?? last?.explanation ?? (last?.reason === 'router decision' ? 'No specific reason was recorded.' : last?.reason);
  const status = sessionStatus(session, live.mode);
  const contentWidth = width - 4;
  return (
    <Box flexDirection="column">
      <Rule width={width} label={heading} />
      <Box flexDirection="column" paddingX={2}>
        <Text bold>{cutMiddle(`${AGENTS[session.agent].name} · ${session.project} · ${session.id.slice(0, 6)}`, contentWidth)}</Text>
        <Text color={session.lastBlocked || session.disconnected || last && last.outcome !== 'ok' ? 'warn' : 'muted'}>{status}</Text>
        {last ? (
          <Box flexDirection="column" marginTop={1}>
            <Text bold>{session.lastBlocked ? 'Previous request' : 'Last request'}</Text>
            <Text>{cutMiddle(`${last.tier} · ${last.model} on ${last.account}`, contentWidth)}</Text>
          </Box>
        ) : null}
        {explanation ? (
          <Box flexDirection="column" marginTop={1}>
            <Text bold>{session.lastBlocked ? 'Why it was blocked' : 'Routing reason'}</Text>
            <Text>{explanation}</Text>
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}

function LiveSessions({ live, top, count, width, gap }: { live: WorkspaceActivity; top: number; count: number; width: number; gap: number }) {
  const { mode, projectKey } = live;
  const ordered = orderedSessions(live);
  const shown = ordered.slice(top, top + count);
  const section = ordered.length > count ? `LIVE SESSIONS · ${top + 1}–${top + shown.length} of ${ordered.length}` : 'LIVE SESSIONS';
  const headingWidth = Math.min(32, Math.floor((width - 4) * 0.39));
  const detailWidth = width - 4 - headingWidth - 2;
  return (
    <Box marginTop={gap} flexDirection="column">
      <Rule width={width} label={section} />
      <Box flexDirection="column" paddingX={2}>
        {shown.map((session) => {
          const { agent, project, projectKey: sessionProject, id, disconnected, pending, last, lastBlocked } = session;
          const heading = `${AGENTS[agent].name} · ${sessionProject === projectKey ? 'here' : project}`;
          const status = sessionStatus(session, mode);
          const detail = last && !disconnected && !pending && !lastBlocked && mode === 'on'
            ? `${last.outcome === 'ok' ? last.tier : 'Failed'} · ${last.model}` : status;
          return (
            <Text key={id}>
              <Text bold>{cutMiddle(heading, headingWidth).padEnd(headingWidth)}</Text>
              <Text color={pending && mode === 'on' ? 'accent' : disconnected ? 'warn' : 'muted'}>{'  ' + cut(detail, detailWidth)}</Text>
            </Text>
          );
        })}
      </Box>
    </Box>
  );
}

export function AgentsTab({ state, width }: { state: TabState<'agent'>; width: number }) {
  const { data, focus } = state;
  if (focus.at === 'model-picker') return <ModelPicker state={state} focus={focus} />;
  if (focus.at === 'direct') return (
    <Notice title={'Start ' + AGENTS[focus.agent].name + ' without PHANTOM?'} color="warn">
      <Text>The agent will use its own account and billing.</Text>
      <Buttons focused={focus.highlighted} buttons={[{ value: 'cancel', label: 'Cancel' }, { value: 'confirm', label: 'Start directly' }]} />
    </Notice>
  );
  if (focus.at === 'session') return <SessionDetails live={data.live} id={focus.sessionId} width={width} />;
  if (focus.at === 'review-connection') return <ReviewConnection review={focus.review} size={state.size} highlighted={focus.highlighted} />;
  const { spacious, compact, bannerRows, gap, sessionRows } = agentLayout(state.size, orderedStartableAgents(data).length);
  const contentWidth = width - 4;
  const setup = Boolean((!data.configured && !data.recommended) || data.problem);
  const hasProvider = data.providers.some((provider) => provider.state.ready);
  const showsActivity = !compact && !setup && data.localLog && data.usage['1'].requests > 0;

  return (
    <Box flexDirection="column">
      <Box flexDirection="column" paddingX={2} marginY={compact ? 0 : 1}>
        {compact ? <Text bold color="accent">PHANTOM</Text> : <Wordmark columns={contentWidth} rows={bannerRows} />}
      </Box>
      <Rule width={width} label="AGENTS" />
      <Box marginX={2} marginTop={spacious ? 1 : 0} flexDirection="column">
        <RoutingStatus data={data} width={contentWidth} />
        <AgentLauncher data={data} focused={focus.at === 'agent' ? focus.agent : null} width={contentWidth} />
      </Box>
      <Box marginTop={gap} flexDirection="column">
        <Rule width={width} label={data.projectOverrides ? "PROJECT ROUTING" : data.recommended ? "RECOMMENDED MODELS" : "ROUTING"} />
        <Box flexDirection="column" paddingX={2} marginTop={spacious && !setup ? 1 : 0}>
          {data.retiredProvider ? <Text color="warn">PHANTOM retired this provider. Choose new models.</Text> : data.projectProblem ? <Text color="warn">{data.projectProblem}</Text> : setup ? <SetupPrompt data={data} focused={focus.at === 'set-up'} hasProvider={hasProvider} /> : <TierRows data={data} focused={focus.at === 'tier' ? focus.row : null} width={contentWidth} />}
        </Box>
      </Box>
      {data.live.sessions.length > 0 ? <LiveSessions live={data.live} top={focus.at === 'help' ? 0 : focus.sessionTop ?? 0} count={sessionRows} width={width} gap={gap} /> : showsActivity ? (
        <Box marginTop={gap} flexDirection="column">
          <Rule width={width} label="LAST 24 HOURS" />
          <Box paddingX={2} marginTop={spacious ? 1 : 0}>
            <StatsLine data={data} width={contentWidth} />
          </Box>
        </Box>
      ) : null}
    </Box>
  );
}
