// docs: The Home tab of the settings workspace: six figures (the Standard and Frontier models, and the last day's requests, tokens, share on Frontier and median latency), each on a card of the surface colour, three across at 120 columns or wider and two across below, with a gap of the ground between cards, and under them the last day's requests per hour stacked by tier (chart.mts) in the rows left, hidden when too few are left
// Ported from ramp-public/ramp-cli (MIT, see cli/THIRD_PARTY_NOTICES.md): the chart under the figures from src/ramp_cli/router_ui/tabs/home.py
import { Box, Text, useColorsOn } from './colors.tsx';
import { MIN_CHART_ROWS, usageChart, type ChartLine, type HourColumn } from './chart.mts';
import type { Figure } from './data.mts';
import { cut } from './parts.tsx';
import type { Size } from './step.mts';

const ROWS_AROUND_TAB = 5;
const FIGURE_ROWS = 3;
const CHART_INDENT = 2;
const CHART_RIGHT_MARGIN = 2;
const CARD_PADDING = 2;

function Chart({ lines }: { lines: ChartLine[] }) {
  const colorsOn = useColorsOn();
  return (
    <Box flexDirection="column" marginTop={1} paddingLeft={CHART_INDENT}>
      {lines.map((line, row) => (
        <Text key={row}>
          {line.length === 0 ? ' ' : null}
          {line.map((run, k) => {
            switch (run.tone) {
              case 'standard':
                return <Text key={k} color={colorsOn ? 'accent' : 'muted'}>{run.text}</Text>;
              case 'frontier':
                return <Text key={k} color="frontier">{run.text}</Text>;
              case 'axis':
                return <Text key={k} color="muted">{run.text}</Text>;
              case 'plain':
                return <Text key={k}>{run.text}</Text>;
              default: {
                const unhandled: never = run.tone;
                return unhandled;
              }
            }
          })}
        </Text>
      ))}
    </Box>
  );
}

export function HomeTab({ figures, hours, size }: { figures: Figure[]; hours: HourColumn[]; size: Size }) {
  const width = size.columns;
  const across = width >= 120 ? 3 : 2;
  const card = Math.floor((width - 2 - (across - 1)) / across);
  const room = card - 2 * CARD_PADDING;
  const lines: Figure[][] = [];
  for (let k = 0; k < figures.length; k += across) lines.push(figures.slice(k, k + across));
  const figureRows = lines.length * FIGURE_ROWS + lines.length - 1;
  const free = size.rows - ROWS_AROUND_TAB - figureRows - 1;
  const chartRows = free > MIN_CHART_ROWS ? free - 1 : free;
  const chart = usageChart(hours, width - 1 - CHART_INDENT - CHART_RIGHT_MARGIN, chartRows);
  return (
    <Box flexDirection="column" paddingLeft={1}>
      <Box flexDirection="column" gap={1}>
        {lines.map((line, row) => (
          <Box key={row} gap={1}>
            {line.map((figure) => (
              <Box key={figure.label} width={card} flexDirection="column" paddingX={CARD_PADDING} backgroundColor="surface">
                <Text color="muted">{cut(figure.label, room)}</Text>
                <Text bold>{cut(figure.value, room)}</Text>
                <Text color="muted">{cut(figure.detail, room)}</Text>
              </Box>
            ))}
          </Box>
        ))}
      </Box>
      {chart ? <Chart lines={chart} /> : null}
    </Box>
  );
}
