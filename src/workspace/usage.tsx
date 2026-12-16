// docs: The Usage tab of the settings workspace: `phantom report` for the last 1, 7 or 30 days, picked from a list of three choices, with the report cut to the window and scrolled with ↑↓ when it is taller
import { Box, Text } from './colors.tsx';
import { USAGE_DAYS } from './data.mts';
import { reportRows, usageReport, type WorkspaceState } from './step.mts';

export function UsageTab({ state }: { state: WorkspaceState }) {
  const focused = state.focus.at === 'row' ? state.focus.value : null;
  const scrolling = state.focus.at === 'report';
  const top = state.focus.at === 'report' ? state.focus.top : 0;
  const lines = usageReport(state);
  const rows = reportRows(state.size);
  return (
    <Box flexDirection="column" paddingLeft={2}>
      {USAGE_DAYS.map((d) => (
        <Text key={d} bold={d === focused}>
          <Text color="accent">{d === focused ? '❯ ' : '  '}</Text>
          <Text color={d === state.usageDays ? 'accent' : undefined}>{d === state.usageDays ? '● ' : '○ '}</Text>
          {d === '1' ? 'last day' : `last ${d} days`}
        </Text>
      ))}
      <Text> </Text>
      {lines.slice(top, top + rows).map((line, k) => (
        <Text key={top + k}>{line || ' '}</Text>
      ))}
      {lines.length > rows ? (
        <Text color="muted">
          {`lines ${top + 1}–${Math.min(top + rows, lines.length)} of ${lines.length}`}
          {scrolling ? '' : '   ↓ for more'}
        </Text>
      ) : null}
    </Box>
  );
}
