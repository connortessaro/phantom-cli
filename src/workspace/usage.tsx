import { SessionDetails } from './agents.tsx';
import { Box, Text } from './colors.tsx';
import { usageChart } from './chart.mts';
import { USAGE_DAYS, type UsageDays } from './data.mts';
import { ChartBlock } from './parts.tsx';
import { compactCount, type ReportLine } from './report-table.mts';
import { reportLayout, reportRows, reportWidth } from './layout.mts';
import { usageReport } from './report-tab.mts';
import type { TabState } from './state.mts';

const DAY_LABELS: Record<UsageDays, string> = {
  '1': '24 hours',
  '7': '7 days',
  '30': '30 days',
};

const BAR_PATTERN = /(━+|─+)/;

function ReportLineText({ line }: { line: ReportLine }) {
  if (line.kind === 'title') {
    return (
      <Text>
        <Text color="accent">▌</Text>
        <Text bold color="accent">{` ${line.text.toUpperCase()}`}</Text>
      </Text>
    );
  }
  if (line.kind === 'header') return <Text color="muted">{line.text || ' '}</Text>;
  return (
    <Text>
      {(line.text || ' ').split(BAR_PATTERN).map((part, index) => (
        <Text key={index} color={part.startsWith('━') ? 'accent' : part.startsWith('─') ? 'accentDeep' : undefined}>{part}</Text>
      ))}
    </Text>
  );
}

export function UsageTab({ state }: { state: TabState<'report'> }) {
  const focus = state.focus;
  if (focus.at === 'live') return <SessionDetails live={state.data.live} id={focus.sessionId} width={state.size.columns} />;
  const rangeFocused = focus.at === 'range';
  const scrolling = focus.at === 'lines';
  const top = focus.at === 'lines' ? focus.top : 0;
  const width = state.size.columns;
  const innerWidth = reportWidth(state.size);
  const layout = reportLayout(state.size);

  const report = state.data.usage[state.usageDays];
  const measured = report.models.reduce((sum, m) => sum + m.measured_requests, 0);
  const tokens = report.models.reduce((sum, m) => sum + (m.tokens_in ?? 0) + (m.tokens_out ?? 0), 0);
  const frontierPct = report.requests ? `${Math.round((100 * report.tiers.frontier) / report.requests)}%` : '–';

  const chart = layout.chartHeight > 0 && report.requests > 0 ? usageChart(state.data.charts[state.usageDays], innerWidth, layout.chartHeight, state.usageDays) : null;
  const lines = usageReport(state);
  const canScroll = lines.length > layout.linesHeight;
  const visibleRows = reportRows(state.size, lines.length);
  const failures = report.failures.reduce((sum, failure) => sum + failure.requests, 0);
  const shown = lines.slice(top, top + visibleRows);

  return (
    <Box flexDirection="column">
      <Box flexShrink={0} paddingLeft={2} marginBottom={1}>
        <Text>
          <Text bold color={rangeFocused ? 'accentBright' : 'accentDim'}>
            {rangeFocused ? '▸ RANGE  ' : 'RANGE    '}
          </Text>
          {USAGE_DAYS.map((d, k) => {
            const on = d === state.usageDays;
            return (
              <Text key={d}>
                <Text color={on ? 'accent' : 'muted'}>{on ? '(●) ' : '( ) '}</Text>
                <Text bold={on} color={on ? 'accentBright' : 'muted'}>
                  {DAY_LABELS[d]}
                </Text>
                {k < USAGE_DAYS.length - 1 ? '   ' : ''}
              </Text>
            );
          })}
        </Text>
      </Box>

      <Box flexShrink={0} backgroundColor="surface" marginX={2} paddingX={1} marginBottom={1}>
        <Text>
          <Text bold color="accentBright">{String(report.requests)}</Text>
          <Text color="muted">{' REQUESTS'}</Text>
          <Text color="accentDeep">{'   │   '}</Text>
          <Text bold color="accentBright">{measured ? compactCount(tokens) + (measured < report.requests ? '+' : '') : '–'}</Text>
          <Text color="muted">{' TOKENS'}</Text>
          <Text color="accentDeep">{width >= 80 ? '   │   ' : '\n'}</Text>
          <Text bold color="accentBright">{frontierPct}</Text>
          <Text color="muted">{' ON FRONTIER'}</Text>
          <Text color="accentDeep">{'   │   '}</Text>
          <Text bold color={failures ? 'warn' : 'accentBright'}>{String(failures)}</Text>
          <Text color={failures ? 'warn' : 'muted'}>{' FAILED'}</Text>
        </Text>
      </Box>

      {chart ? (
        <Box flexDirection="column" flexShrink={0} paddingLeft={2} marginBottom={1}>
          <ChartBlock chart={chart} />
        </Box>
      ) : null}

      <Box flexDirection="column" flexGrow={1} overflowY="hidden" paddingLeft={2}>
        {shown.map((line, k) => (
          <ReportLineText key={top + k} line={line} />
        ))}
        {canScroll ? (
          <Text color="muted">
            {`lines ${top + 1}–${Math.min(top + visibleRows, lines.length)} of ${lines.length}`}
            {scrolling ? '  ↑↓ scroll' : '  ↓ scroll'}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}
