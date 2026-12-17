// Ported from ramp-public/ramp-cli (MIT, see cli/THIRD_PARTY_NOTICES.md): src/ramp_cli/router_ui/chart.py and the MIN_CHART_ROWS rule in widgets.py and tabs/home.py
import { TIERS, TIER_NAME, type Tier } from '../local/config.mts';
import type { RequestRecord } from '../local/request-log.mts';

export type HourColumn = { start: number } & Record<Tier, number>;

export type Stack = { cells: Record<Tier, number>; cap: { eighths: number; tier: Tier } | null };

export type ChartTone = Tier | 'axis' | 'plain';
export type ChartRun = { text: string; tone: ChartTone };
export type ChartLine = ChartRun[];

export const MIN_CHART_ROWS = 7;

const HOUR = 3_600_000;
const DAY = 86_400_000;
const HOURS = 24;
const EIGHTHS = ' ▁▂▃▄▅▆▇';
const ROWS_AROUND_PLOT = 3;

export function hourlyRequests(records: RequestRecord[], now: number): HourColumn[] {
  const thisHour = new Date(now);
  thisHour.setMinutes(0, 0, 0);
  const columns: HourColumn[] = Array.from({ length: HOURS }, (_, k) => ({ start: thisHour.getTime() - (HOURS - 1 - k) * HOUR, standard: 0, frontier: 0 }));
  for (const record of records) {
    const at = Date.parse(record.at);
    const index = HOURS - 1 + Math.floor((at - thisHour.getTime()) / HOUR);
    if (at <= now && index >= 0 && index < HOURS) columns[index][record.picked]++;
  }
  return columns;
}

export function dailyRequests(records: RequestRecord[], days: number, now: number): HourColumn[] {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const startOfToday = today.getTime();
  const columns: HourColumn[] = Array.from({ length: days }, (_, k) => {
    const d = new Date(today);
    d.setDate(d.getDate() - (days - 1 - k));
    return { start: d.getTime(), standard: 0, frontier: 0 };
  });
  for (const record of records) {
    const at = Date.parse(record.at);
    const index = days - 1 + Math.floor((at - startOfToday) / DAY);
    if (at <= now && index >= 0 && index < days) columns[index][record.picked]++;
  }
  return columns;
}

const total = (column: HourColumn) => column.standard + column.frontier;

export function stackColumn(column: HourColumn, scale: number, height: number): Stack {
  const cells = { standard: 0, frontier: 0 };
  const sum = total(column);
  if (sum <= 0 || scale <= 0) return { cells, cap: null };
  const eighths = Math.max(1, Math.round((height * 8 * sum) / scale));
  const full = Math.floor(eighths / 8);
  const remainder = eighths % 8;
  const present = TIERS.filter((tier) => column[tier] > 0);
  const top = present[present.length - 1];
  const kept = full < present.length ? [...present].sort((a, b) => column[b] - column[a]).slice(0, full) : present;
  for (const tier of kept) cells[tier] = Math.max(1, Math.floor((full * column[tier]) / sum));
  if (kept.length) {
    const largest = kept.reduce((a, b) => (column[b] > column[a] ? b : a));
    const given = kept.reduce((count, tier) => count + cells[tier], 0);
    cells[largest] = Math.max(1, cells[largest] + full - given);
  }
  return { cells, cap: remainder ? { eighths: remainder, tier: top } : null };
}

function slotWidths(width: number, count: number): number[] {
  return Array.from({ length: count }, (_, k) => Math.floor(((k + 1) * width) / count) - Math.floor((k * width) / count));
}

type Cell = { char: string; tone: ChartTone };

function place(line: Cell[], start: number, text: string, floor: number): number {
  const from = Math.max(start, floor, 0);
  if (from + text.length > line.length) return floor;
  [...text].forEach((char, k) => (line[from + k] = { char, tone: 'axis' }));
  return from + text.length + 1;
}

function toRuns(cells: Cell[]): ChartLine {
  const runs: ChartLine = [];
  for (const cell of cells) {
    const last = runs[runs.length - 1];
    if (last && last.tone === cell.tone) last.text += cell.char;
    else runs.push({ text: cell.char, tone: cell.tone });
  }
  return runs;
}

const blank = (width: number): Cell[] => Array.from({ length: width }, () => ({ char: ' ', tone: 'plain' as ChartTone }));

const hourLabels = (start: number) => {
  const hour = String(new Date(start).getHours()).padStart(2, '0');
  return [`${hour}:00`, hour];
};

const dayLabels = (start: number) => {
  const date = new Date(start);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return [`${month}/${day}`, day];
};

function legend(label: string): ChartLine {
  const runs: ChartLine = [];
  for (const tier of TIERS) runs.push({ text: '██', tone: tier }, { text: ` ${TIER_NAME[tier]}   `, tone: 'plain' });
  runs.push({ text: label, tone: 'axis' });
  return runs;
}

export function usageChart(columns: HourColumn[], width: number, height: number, days: '1' | '7' | '30' = '1'): ChartLine[] | null {
  if (height < MIN_CHART_ROWS) return null;
  const label = days === '1' ? 'requests per hour (local time)' : `requests per day, last ${days}d`;
  const scale = Math.max(0, ...columns.map(total));
  if (scale === 0) return [legend(label), [{ text: days === '1' ? 'No requests in the last 24 hours.' : `No requests in the last ${days} days.`, tone: 'axis' }]];
  const plot = height - ROWS_AROUND_PLOT;
  const ticks = new Map<number, string>([[0, String(scale)]]);
  const middle = Math.floor(plot / 2);
  const middleValue = Math.round((scale * (plot - middle)) / plot);
  if (plot >= 5 && middleValue > 0 && middleValue < scale) ticks.set(middle, String(middleValue));
  const gutter = Math.max(...[...ticks.values()].map((tick) => tick.length)) + 1;
  const count = columns.length;
  const inner = Math.max(count, width - gutter - 1);
  const gap = inner < 2 * count ? 0 : Math.max(1, Math.floor(inner / count / 4));
  const bar = Math.max(1, Math.floor((inner - (count - 1) * gap) / count));
  const slots = slotWidths(inner - bar * count, count).map((extra) => bar + extra);

  const grid = Array.from({ length: plot }, () => blank(inner));
  let left = 0;
  columns.forEach((column, k) => {
    const start = left + Math.floor((slots[k] - bar) / 2);
    const stack = stackColumn(column, scale, plot);
    const levels = TIERS.flatMap((tier) => Array<Tier>(stack.cells[tier]).fill(tier));
    const paint = (row: number, char: string, tone: ChartTone) => {
      for (let x = start; x < start + bar; x++) grid[row][x] = { char, tone };
    };
    levels.forEach((tier, level) => paint(plot - 1 - level, '█', tier));
    if (stack.cap && levels.length < plot) paint(plot - 1 - levels.length, EIGHTHS[stack.cap.eighths], stack.cap.tier);
    left += slots[k];
  });

  const labels = columns.map((column) => (days === '1' ? hourLabels(column.start) : dayLabels(column.start)));
  const narrowest = Math.min(...slots);
  const found = labels[0].findIndex((_, form) => labels.every((options) => options[form].length < narrowest));
  const form = found === -1 ? labels[0].length - 1 : found;
  const widest = Math.max(...labels.map((options) => options[form].length));
  const stride = Math.ceil((widest + 1) / narrowest);
  const axis = blank(inner);
  let floor = 0;
  left = 0;
  labels.forEach((options, k) => {
    const textLabel = options[form];
    if ((count - 1 - k) % stride === 0) floor = place(axis, left + Math.floor((slots[k] - textLabel.length) / 2), textLabel, floor);
    left += slots[k];
  });

  const edge = (row: number) => (ticks.has(row) ? '┤' : '│');
  const lines = grid.map((cells, row) => [{ text: (ticks.get(row) ?? '').padStart(gutter - 1) + ' ' + edge(row), tone: 'axis' as ChartTone }, ...toRuns(cells)]);
  lines.push([{ text: '0'.padStart(gutter - 1) + ' └' + '─'.repeat(inner), tone: 'axis' }]);
  lines.push([{ text: ' '.repeat(gutter + 1), tone: 'plain' }, ...toRuns(axis)]);
  return [legend(label), ...lines];
}
