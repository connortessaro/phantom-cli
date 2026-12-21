import { describe, it, expect } from 'vitest';
import type { Report } from '../../src/local/report.mts';
import { compactCount, reportTableLines } from '../../src/workspace/report-table.mts';

const BUSY_REPORT: Report = {
  since: null,
  requests: 93,
  from: '2026-12-16T05:38:00.000Z',
  to: '2026-12-16T22:46:00.000Z',
  tiers: { standard: 81, frontier: 12 },
  models: [
    { account: 'zai', model: 'glm-5.4', requests: 81, measured_requests: 81, tokens_in: 972_900, tokens_out: 96_300, total_ms_p50: 5000, total_ms_p95: 8500, first_byte_ms_p50: 570 },
    { account: 'gateway', model: 'anthropic/claude-sonnet-5.5', requests: 12, measured_requests: 12, tokens_in: 143_000, tokens_out: 14_000, total_ms_p50: 5000, total_ms_p95: 8500, first_byte_ms_p50: null },
  ],
  reasons: [
    { reason: 'short', requests: 47 },
    { reason: 'failure-words', requests: 15 },
    { reason: 'router:frontier', requests: 15 },
    { reason: 'router:unavailable', requests: 16, because: [{ cause: 'no-phantom-key', requests: 10 }, { cause: 'timed-out', requests: 6 }] },
  ],
  conversations: { count: 9, started_on_frontier: 1, moved_up: 3, came_back_down: 2 },
  failures: [{ outcome: 'upstream-error', status: 503, requests: 2 }],
};

const EMPTY_REPORT: Report = { ...BUSY_REPORT, requests: 0, from: null, to: null, tiers: { standard: 0, frontier: 0 }, models: [], reasons: [], failures: [] };

const texts = (width: number) => reportTableLines(BUSY_REPORT, width, 'UTC').map((line) => line.text);

describe('the TUI Report tables', () => {
  it('shows each section as a title, tier bars with a share, and one model per row with its timings', () => {
    const lines = reportTableLines(BUSY_REPORT, 110, 'UTC');
    expect(lines.filter((line) => line.kind === 'title').map((line) => line.text)).toEqual(['Tiers', 'Models', 'Why each tier was picked', 'Routing histories', 'Failures']);
    const all = lines.map((line) => line.text).join('\n');
    expect(all).toMatch(/Standard +━+─* +81 +87%/);
    expect(all).toMatch(/Frontier +━*─+ +12 +13%/);
    expect(all).toMatch(/glm-5\.4 · zai +81 +972\.9K \/ 96\.3K +5\.0 s +8\.5 s +570 ms/);
    expect(all).toMatch(/anthropic\/claude-sonnet-5\.5 · gateway +12 +143\.0K \/ 14\.0K +5\.0 s +8\.5 s +–/);
    expect(all).not.toContain('total time: median');
  });

  it('says when the period starts and ends in one clock, with its zone named', () => {
    expect(texts(110)[0]).toBe('Dec 16 05:38 – 22:46 (local time)');
    expect(reportTableLines(BUSY_REPORT, 110, 'America/New_York')[0].text).toBe('Dec 16 00:38 – 17:46 (local time)');
  });

  it('puts the cause under each reason that has one, and reads a reason in words', () => {
    const manual = { ...BUSY_REPORT, reasons: [{ reason: 'retry-choice', requests: 1 }] };
    expect(reportTableLines(manual, 110, 'UTC').some(row => row.text.includes('Your retry choice'))).toBe(true);
    const all = texts(110).join('\n');
    expect(all).toContain('failure words');
    expect(all).toContain('router: frontier');
    expect(all).toContain('PHANTOM gave no tier');
    expect(all).toMatch(/↳ no PHANTOM key +10/);
    expect(all).toMatch(/↳ no answer within 5 seconds +6/);
  });

  it('separates worker requests from attempts without disclosing IDs or calling them user tasks', () => {
    const report = { ...BUSY_REPORT, byRole: [
      { role:'worker' as const, workers:2, requests:4, attempts:5, standard:2, frontier:2, interrupted:0 },
      { role:'unknown' as const, requests:1, attempts:1, standard:1, frontier:0, interrupted:0 },
    ] };
    const lines = reportTableLines(report, 56, 'UTC').map(line=>line.text);
    expect(lines).toContain('Requests by role');
    expect(lines).toContain('Routing histories');
    expect(lines.join('\n')).toMatch(/Workers \(2\) +4 requests · 2 Frontier · 5 attempts/);
    expect(lines.join('\n')).toMatch(/Unknown +1 request · 0 Frontier/);
    expect(lines).not.toContain('Tasks');
    for (const width of [20, 30, 60, 120]) {
      expect(reportTableLines(report, width, 'UTC').every(line=>line.text.length<=width)).toBe(true);
    }
  });

  it('lists failures and the routing history counts on one line each', () => {
    const all = texts(110).join('\n');
    expect(all).toContain('9 · 1 first seen on Frontier · 3 moved up partway · 2 came back down');
    expect(all).toContain('2 upstream-error (503)');
    expect(reportTableLines({ ...BUSY_REPORT, failures: [] }, 110, 'UTC').at(-1)?.text).toBe('none');
  });

  it.each([20, 30, 40, 56, 60, 70, 80, 86, 100, 140, 200])('never draws a line wider than %i columns', (width) => {
    for (const line of reportTableLines(BUSY_REPORT, width, 'UTC')) expect(line.text.length + (line.kind === 'title' ? 2 : 0)).toBeLessThanOrEqual(width);
  });

  it('drops the wide columns first as the window narrows and keeps the request count', () => {
    const header = (width: number) => reportTableLines(BUSY_REPORT, width, 'UTC').find((line) => line.kind === 'header')!.text;
    expect(header(100)).toContain('FIRST BYTE');
    expect(header(80)).toContain('P95');
    expect(header(80)).not.toContain('FIRST BYTE');
    expect(header(60)).toContain('TOKENS IN / OUT');
    expect(header(60)).not.toContain('MEDIAN');
    expect(header(40)).toContain('REQ');
    expect(header(40)).not.toContain('TOKENS');
  });

  it('keeps the sentence the CLI prints when nothing was saved', () => {
    expect(reportTableLines(EMPTY_REPORT, 100).map((line) => line.text).join('\n')).toBe('No requests saved yet. phantom saves one line per request while it runs (phantom pi).');
  });

  it('compactCount reads thousands and millions', () => {
    expect([0, 999, 1000, 1500, 972_900, 1_200_000].map(compactCount)).toEqual(['0', '999', '1.0K', '1.5K', '972.9K', '1.2M']);
  });
});

it('labels missing or partial counts even when token columns are hidden', () => {
  const models=[{...BUSY_REPORT.models[0],measured_requests:0,tokens_in:null,tokens_out:null},{...BUSY_REPORT.models[1],measured_requests:3}];
  for(const width of [40,110]){
    const lines=reportTableLines({...BUSY_REPORT,models,failures:[{outcome:'unreachable',status:null,requests:2}]},width).map(line=>line.text).join('\n');
    expect(lines).toContain('usage unavailable');
    expect(lines).toContain('3/12 measured');
    expect(lines).toContain('2 unreachable');
  }
});

it('keeps minority tiers visible even below half a percent', () => {
  const lines = reportTableLines({ ...BUSY_REPORT, requests: 4108, tiers: { standard: 4092, frontier: 16 } }, 100, 'UTC');
  expect(lines.map((line) => line.text)).toEqual(expect.arrayContaining([expect.stringMatching(/^Standard.*>99%/), expect.stringMatching(/^Frontier.*<1%/)]));
});
