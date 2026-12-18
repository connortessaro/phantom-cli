import { describe, it, expect } from 'vitest';
import type { RequestRecord } from '../../src/local/request-log.mts';
import { MIN_CHART_ROWS, dailyRequests, hourlyRequests, stackColumn, usageChart, type HourColumn } from '../../src/workspace/chart.mts';

const NOW = Date.parse('2026-12-06T12:30:00.000Z');
const HOUR = 3_600_000;
const MINUTE = 60_000;

function request(at: number, picked: RequestRecord['picked']): RequestRecord {
  return { at: new Date(at).toISOString(), picked } as RequestRecord;
}

const column = (standard: number, frontier: number): HourColumn => ({ start: 0, standard, frontier });

describe('hourlyRequests', () => {
  it('makes 24 columns an hour apart, the last one holding now', () => {
    const columns = hourlyRequests([], NOW);
    expect(columns).toHaveLength(24);
    columns.slice(1).forEach((c, k) => expect(c.start - columns[k].start).toBe(HOUR));
    expect(columns[23].start).toBeLessThanOrEqual(NOW);
    expect(columns[23].start + HOUR).toBeGreaterThan(NOW);
  });

  it('counts each request in its hour by the tier it was sent to, and leaves out the older and the future ones', () => {
    const hours = hourlyRequests([], NOW);
    const records = [
      request(hours[23].start + MINUTE, 'standard'),
      request(hours[23].start + 2 * MINUTE, 'frontier'),
      request(hours[23].start + 3 * MINUTE, 'standard'),
      request(hours[20].start, 'frontier'),
      request(hours[20].start + HOUR - 1, 'frontier'),
      request(hours[0].start, 'standard'),
      request(hours[0].start - 1, 'standard'),
      request(NOW + MINUTE, 'standard'),
    ];
    const columns = hourlyRequests(records, NOW);
    expect(columns[23]).toMatchObject({ standard: 2, frontier: 1 });
    expect(columns[20]).toMatchObject({ standard: 0, frontier: 2 });
    expect(columns[0]).toMatchObject({ standard: 1, frontier: 0 });
    expect(columns.reduce((sum, c) => sum + c.standard + c.frontier, 0)).toBe(6);
  });
});

describe('stackColumn', () => {
  it('fills the whole height for the tallest column, split by tier, the larger tier taking the cell rounding leaves over', () => {
    expect(stackColumn(column(6, 4), 10, 24)).toEqual({ cells: { standard: 15, frontier: 9 }, cap: null });
    expect(stackColumn(column(1, 3), 4, 8)).toEqual({ cells: { standard: 2, frontier: 6 }, cap: null });
  });

  it('draws the part of a cell left over as an eighth-block cap in the colour of the top tier', () => {
    expect(stackColumn(column(3, 0), 8, 4)).toEqual({ cells: { standard: 1, frontier: 0 }, cap: { eighths: 4, tier: 'standard' } });
    expect(stackColumn(column(2, 1), 8, 4)).toEqual({ cells: { standard: 1, frontier: 0 }, cap: { eighths: 4, tier: 'frontier' } });
  });

  it('shows a column with any requests as at least one eighth', () => {
    expect(stackColumn(column(1, 1), 100, 4)).toEqual({ cells: { standard: 0, frontier: 0 }, cap: { eighths: 1, tier: 'frontier' } });
  });

  it('gives the whole cells to the larger tier when there are fewer cells than tiers', () => {
    expect(stackColumn(column(5, 1), 6, 1)).toEqual({ cells: { standard: 1, frontier: 0 }, cap: null });
    expect(stackColumn(column(1, 5), 6, 1)).toEqual({ cells: { standard: 0, frontier: 1 }, cap: null });
  });

  it('draws nothing for an hour with no requests', () => {
    expect(stackColumn(column(0, 0), 10, 8)).toEqual({ cells: { standard: 0, frontier: 0 }, cap: null });
  });
});

describe('usageChart', () => {
  const hours = hourlyRequests([request(NOW - MINUTE, 'standard'), request(NOW - 5 * HOUR, 'frontier'), request(NOW - 5 * HOUR, 'standard')], NOW);
  const widthOf = (line: { text: string }[]) => line.reduce((sum, run) => sum + [...run.text].length, 0);

  it('hides when fewer than MIN_CHART_ROWS rows are free', () => {
    expect(usageChart(hours, 80, MIN_CHART_ROWS - 1)).toBeNull();
    expect(usageChart(hours, 80, 0)).toBeNull();
  });

  it('takes exactly the rows it is given and no more than the width, at every size it shows', () => {
    for (const [width, height] of [
      [60, MIN_CHART_ROWS],
      [76, 9],
      [116, 26],
      [200, 40],
    ]) {
      const lines = usageChart(hours, width, height)!;
      expect(lines).toHaveLength(height);
      for (const line of lines) expect(widthOf(line)).toBeLessThanOrEqual(width);
    }
  });

  it('says there were no requests instead of drawing empty columns', () => {
    const lines = usageChart(hourlyRequests([], NOW), 80, 20)!;
    expect(lines.length).toBeLessThan(20);
    const lines7 = usageChart(dailyRequests([], 7, NOW), 80, 20, '7')!;
    expect(lines7.map((l) => l.map((r) => r.text).join('')).join('\n')).toContain('last 7 days');
  });

  it('dailyRequests buckets records into the requested number of local days', () => {
    const cols = dailyRequests([request(NOW, 'standard'), request(NOW - 3 * 86_400_000, 'frontier')], 7, NOW);
    expect(cols).toHaveLength(7);
    expect(cols[6].standard).toBe(1);
    expect(cols[3].frontier).toBe(1);
  });
});

it('keeps future calls out of daily charts at both report ranges', () => {
  for(const days of ['7','30'] as const){
    const columns=dailyRequests([request(NOW+1,'frontier'),request(NOW,'standard')],Number(days),NOW);
    expect(columns.at(-1)).toMatchObject({standard:1,frontier:0});
    for(const width of [42,150]) expect(usageChart(columns,width,10,days)).not.toBeNull();
  }
});
