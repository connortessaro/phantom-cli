import path from 'node:path';
import { AGENTS } from '../agents/command.mts';
import type { ConnectionReview } from '../bridge/connection.mts';
import { label } from '../bridge/live.mts';
import { accountStillNeeds } from '../cli/accounts.mts';
import { wordmark } from '../core/brand.mts';
import { TIERS, type Tier } from '../local/config.mts';
import { Box, Text, type ExactColor } from './colors.tsx';
import { providerOfTarget, type WorkspaceActivity, type WorkspaceData } from './data.mts';
import { cut, cutMiddle } from '../core/style.mts';
import { Buttons, Notice, Rule } from './parts.tsx';
import { agentLayout, agentRowAction, orderedSessions, orderedStartableAgents, reviewLayout } from './agent-tab.mts';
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
  const provider = providerOfTarget(data.saved[tier], data.providers);
  return provider ? accountStillNeeds(provider) : null;
}

function AgentLauncher({ data, focused, width }: { data: WorkspaceData; focused: string | null; width: number }) {
  const ordered = orderedStartableAgents(data);
  return (
    <Box flexDirection="column" width={width}>
      {ordered.map((agent, index) => {
        const selected = agent.agent === focused;
        const { live } = data;
        const action = agentRowAction(data, agent);
        const status = live.approvedHere.includes(agent.agent) ? 'Approved here'
          : live.needsReview.includes(agent.agent) ? 'Review needed'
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
              {action.kind === 'unavailable' ? actionLabel + '  ' : selected ? `${actionLabel} ↵  ` : ''}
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

function TierRows({ data, width }: { data: WorkspaceData; width: number }) {
  const tiers = TIERS.map((tier) => ({ tier, figure: data.figures.tiers[tier] }));
  const longestModel = Math.max(0, ...tiers.map(({ figure }) => figure.value.length));
  const longestNote = Math.max(0, ...tiers.map(({ tier }) => tierNote(data, tier).length));
  const modelWidth = Math.min(longestModel, Math.max(12, width - TIER_DOT_WIDTH - TIER_LABEL_WIDTH - 2 - longestNote));
  const detailRoom = width - TIER_DOT_WIDTH - TIER_LABEL_WIDTH - modelWidth - 2;
  return (
    <Box flexDirection="column" width={width}>
      {tiers.map(({ tier, figure }) => {
        const note = tierNote(data, tier);
        const detail = cut(figure.detail, Math.max(0, detailRoom - (note ? note.length + 2 : 0)));
        return (
          <Box key={tier} justifyContent="space-between" width={width}>
            <Text>
              <Text color={tier === 'standard' ? 'accent' : 'accentBright'}>● </Text>
              <Text color="muted">{figure.label.padEnd(TIER_LABEL_WIDTH)}</Text>
              <Text bold>{cut(figure.value, modelWidth).padEnd(modelWidth)}</Text>
            </Text>
            <Text>
              <Text color="muted">{detail}</Text>
              {note ? <Text bold color="warn">{`${detail ? '  ' : ''}${note}`}</Text> : null}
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
        {data.problem ?? (hasProvider ? 'Pick a model for each tier to start agents.' : 'Connect an account, then pick a model for each tier.')}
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

function RoutingStatus({ live, width }: { live: WorkspaceActivity; width: number }) {
  const pending = live.sessions
    .filter((session) => session.projectKey === live.projectKey && !session.disconnected)
    .reduce((total, session) => total + session.pending, 0);
  const status = live.mode === 'on'
    ? pending ? `Routing · ${pending} in flight` : 'Routing on'
    : (live.mode === 'paused' ? 'Paused' : 'Routing off') + (pending ? ` · ${pending} finishing` : '');
  return (
    <Box justifyContent="space-between" width={width}>
      <Text bold>{cutMiddle(live.projectName, width - status.length - 3)}</Text>
      <Text bold color={live.mode === 'on' ? 'accent' : 'warn'}>{status}</Text>
    </Box>
  );
}

type LiveSession = WorkspaceActivity['sessions'][number];

function sessionStatus(session: LiveSession, mode: WorkspaceActivity['mode']) {
  if (session.disconnected) return 'Disconnected · Relaunch';
  if (session.pending) return `${mode === 'on' ? 'Routing' : 'Finishing'} ${session.pending} ${session.pending === 1 ? 'request' : 'requests'}`;
  if (mode === 'off') return 'Off';
  if (mode === 'paused') return 'Paused';
  if (session.lastBlocked) return 'Request blocked';
  if (!session.last) return 'Waiting for first request';
  return session.last.outcome === 'ok' ? 'Idle' : 'Request failed';
}

function SessionDetails({ live, id, width }: { live: WorkspaceActivity; id: string; width: number }) {
  const sessions = orderedSessions(live);
  const index = sessions.findIndex((session) => session.id === id);
  const session = sessions[index];
  const heading = session ? `SESSION ${index + 1} OF ${sessions.length}` : 'SESSION ENDED';
  if (!session) return <Rule width={width} label={heading} />;
  const last = session.last;
  const frontier = session.frontierLimit === null ? `${session.frontierAttempts} attempts · Unlimited`
    : session.frontierLimit === 0 ? 'Off' : `${session.frontierAttempts} of ${session.frontierLimit} attempts`;
  const explanation = session.lastBlocked ?? last?.explanation ?? (last?.reason === 'router decision' ? 'No specific reason was recorded.' : last?.reason);
  const status = sessionStatus(session, live.mode);
  const contentWidth = width - 4;
  return (
    <Box flexDirection="column">
      <Rule width={width} label={heading} />
      <Box flexDirection="column" paddingX={2}>
        <Text bold>{cutMiddle(`${AGENTS[session.agent].name} · ${session.project} · ${session.id.slice(0, 6)}`, contentWidth)}</Text>
        <Text color={session.lastBlocked || session.disconnected || last && last.outcome !== 'ok' ? 'warn' : 'muted'}>{status}</Text>
        <Text color="muted">Frontier · {frontier}</Text>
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
          const { agent, project, projectKey: sessionProject, id, disconnected, pending, last, lastBlocked, frontierLimit, frontierAttempts } = session;
          const heading = `${AGENTS[agent].name} · ${sessionProject === projectKey ? 'here' : project}`;
          const status = sessionStatus(session, mode);
          const detail = last && !disconnected && !pending && !lastBlocked && mode === 'on'
            ? `${last.outcome === 'ok' ? last.tier : 'Failed'} · ${last.model}` : status;
          const budget = frontierLimit === null ? '' : frontierLimit === 0 ? ' · Frontier off' : ` · Frontier ${frontierAttempts}/${frontierLimit}`;
          return (
            <Text key={id}>
              <Text bold>{cutMiddle(heading, headingWidth).padEnd(headingWidth)}</Text>
              <Text color={pending && mode === 'on' ? 'accent' : disconnected ? 'warn' : 'muted'}>{'  ' + cut(detail + budget, detailWidth)}</Text>
            </Text>
          );
        })}
      </Box>
    </Box>
  );
}

export function AgentsTab({ state, width }: { state: TabState<'agent'>; width: number }) {
  const { data, focus } = state;
  if (focus.at === 'session') return <SessionDetails live={data.live} id={focus.sessionId} width={width} />;
  if (focus.at === 'review-connection') return <ReviewConnection review={focus.review} size={state.size} highlighted={focus.highlighted} />;
  const { spacious, compact, bannerRows, gap, sessionRows } = agentLayout(state.size, orderedStartableAgents(data).length);
  const contentWidth = width - 4;
  const setup = Boolean(!data.configured || data.problem);
  const hasProvider = data.providers.some((provider) => provider.state.ready);
  const showsActivity = !compact && !setup && data.localLog && data.usage['1'].requests > 0;

  return (
    <Box flexDirection="column">
      <Box flexDirection="column" paddingX={2} marginY={compact ? 0 : 1}>
        {compact ? <Text bold color="accent">PHANTOM</Text> : <Wordmark columns={contentWidth} rows={bannerRows} />}
      </Box>
      <Rule width={width} label="AGENTS" />
      <Box marginX={2} marginTop={spacious ? 1 : 0} flexDirection="column">
        <RoutingStatus live={data.live} width={contentWidth} />
        <AgentLauncher data={data} focused={focus.at === 'agent' ? focus.agent : null} width={contentWidth} />
      </Box>
      <Box marginTop={gap} flexDirection="column">
        <Rule width={width} label="ROUTING" />
        <Box flexDirection="column" paddingX={2} marginTop={spacious && !setup ? 1 : 0}>
          {setup ? <SetupPrompt data={data} focused={focus.at === 'set-up'} hasProvider={hasProvider} /> : <TierRows data={data} width={contentWidth} />}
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
