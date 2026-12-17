import { accountStillNeeds } from '../cli/accounts.mts';
import { wordmark } from '../core/brand.mts';
import { Box, Text, type ExactColor } from './colors.tsx';
import { providerOfTarget, type WorkspaceData } from './data.mts';
import { Rule, cut } from './parts.tsx';
import { orderedStartableAgents } from './step.mts';

type Tier = 'standard' | 'frontier';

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
  const target = data.saved[tier];
  const provider = target ? providerOfTarget(target, data.providers) : undefined;
  return provider ? accountStillNeeds(provider) : null;
}

function AgentLauncher({ data, focused, width, setup }: { data: WorkspaceData; focused: string | null; width: number; setup: boolean }) {
  const ordered = orderedStartableAgents(data);
  return (
    <Box flexDirection="column" width={width}>
      {ordered.map((agent, index) => {
        const selected = agent.agent === focused;
        const lastUsed = data.lastRun?.agent === agent.agent ? `last used ${data.lastRun.ago}` : '';
        const action = !agent.installed ? 'Not installed' : setup ? 'Set up' : !data.phantomKeyFound ? 'Sign in' : 'Start';
        return (
          <Box key={agent.agent} backgroundColor={selected ? 'selected' : undefined} justifyContent="space-between" width={width}>
            <Text>
              <Text bold color="accent">{selected ? ' ▸ ' : '   '}</Text>
              <Text color={selected ? 'accent' : 'muted'}>{`${index + 1}   `}</Text>
              <Text bold={selected} color={!agent.installed ? 'muted' : selected ? 'accentBright' : 'text'}>{agent.name.padEnd(15)}</Text>
              {width >= 56 && lastUsed ? <Text color="muted">{lastUsed}</Text> : null}
            </Text>
            <Text bold={selected} color={selected && agent.installed ? 'accent' : 'muted'}>
              {selected && agent.installed ? `${action} ↵  ` : !agent.installed ? action + '  ' : ''}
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
  const tiers = data.figures.filter((figure) => figure.label === 'Standard' || figure.label === 'Frontier');
  const longestModel = Math.max(0, ...tiers.map((figure) => figure.value.length));
  const longestNote = Math.max(0, ...tiers.map((figure) => tierNote(data, figure.label.toLowerCase() as Tier).length));
  const modelWidth = Math.min(longestModel, Math.max(12, width - TIER_DOT_WIDTH - TIER_LABEL_WIDTH - 2 - longestNote));
  const detailRoom = width - TIER_DOT_WIDTH - TIER_LABEL_WIDTH - modelWidth - 2;
  return (
    <Box flexDirection="column" width={width}>
      {tiers.map((figure) => {
        const tier = figure.label.toLowerCase() as Tier;
        const note = tierNote(data, tier);
        const detail = cut(figure.detail, Math.max(0, detailRoom - (note ? note.length + 2 : 0)));
        return (
          <Box key={figure.label} justifyContent="space-between" width={width}>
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

const STAT_LABELS = ['Requests', 'Tokens', 'On Frontier', 'Latency'];
const STAT_SEPARATOR = '   │   ';

function StatsLine({ data, width }: { data: WorkspaceData; width: number }) {
  const all = STAT_LABELS.flatMap((label) => data.figures.filter((figure) => figure.label === label));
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

function SetupPrompt({ data, focused, hasProvider }: { data: WorkspaceData; focused: string | null; hasProvider: boolean }) {
  return (
    <Box flexDirection="column">
      <Text color={data.problem ? 'warn' : 'muted'} wrap="truncate">
        {data.problem ?? (hasProvider ? 'Pick a model for each tier, then sign in to Phantom to start agents.' : 'Connect an account, pick models, then sign in to Phantom.')}
      </Text>
      <Text color="accent" bold>{focused === 'setup-cta' ? '▸ ' : '  '}{hasProvider && !data.problem ? 'Open Settings' : 'Open Providers'}  ↵</Text>
    </Box>
  );
}

const CHROME_ROWS = 4;
const BANNER_MARGIN_ROWS = 2;
const TALLEST_BANNER_ROWS = 10;
const SPACIOUS_ROWS = 33;
const SPACIOUS_RESERVED_ROWS = 23;
const SNUG_RESERVED_ROWS = 18;
const COMPACT_ROWS = 22;

export function AgentsTab({ data, focused, width, rows }: { data: WorkspaceData; focused: string | null; width: number; rows: number }) {
  const spacious = rows >= SPACIOUS_ROWS;
  const compact = rows < COMPACT_ROWS;
  const bannerRows = Math.min(Math.round(width / 14), TALLEST_BANNER_ROWS, rows - (spacious ? SPACIOUS_RESERVED_ROWS : SNUG_RESERVED_ROWS));
  const contentWidth = width - 4;
  const setup = Boolean(!data.configured || data.problem);
  const hasProvider = data.providers.some((provider) => provider.state.ready);
  const showsActivity = !compact && !setup && data.localLog && data.usage['1'].requests > 0;
  const gap = spacious ? 2 : compact ? 0 : 1;

  return (
    <Box flexDirection="column">
      <Box flexDirection="column" paddingX={2} marginY={compact ? 0 : 1}>
        {compact ? <Text bold color="accent">PHANTOM</Text> : <Wordmark columns={contentWidth} rows={bannerRows} />}
      </Box>
      <Rule width={width} label="AGENTS" />
      <Box marginX={2} marginTop={spacious ? 1 : 0}>
        <AgentLauncher data={data} focused={focused} width={contentWidth} setup={setup} />
      </Box>
      <Box marginTop={gap} flexDirection="column">
        <Rule width={width} label="ROUTING" />
        <Box flexDirection="column" paddingX={2} marginTop={spacious && !setup ? 1 : 0}>
          {setup ? <SetupPrompt data={data} focused={focused} hasProvider={hasProvider} /> : <TierRows data={data} width={contentWidth} />}
        </Box>
      </Box>
      {showsActivity ? (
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
