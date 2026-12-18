import { describe, expect, it } from 'vitest';
import { consentParagraphGap, consentRowsNeeded, contentTopPadding, reportLayout, reportRows, tooSmall } from '../../src/workspace/layout.mts';

describe('workspace layout', () => {
  it('draws from 60 columns by 16 rows, and asks for room below that', () => {
    expect(tooSmall({ columns: 60, rows: 16 })).toBe(false);
    expect(tooSmall({ columns: 59, rows: 40 })).toBe(true);
    expect(tooSmall({ columns: 200, rows: 15 })).toBe(true);
  });

  it('puts a blank row above every tab but Agent once the window has 24 rows', () => {
    for (const tab of ['providers', 'settings', 'report'] as const) {
      expect(contentTopPadding(tab, { columns: 100, rows: 23 })).toBe(0);
      expect(contentTopPadding(tab, { columns: 100, rows: 24 })).toBe(1);
    }
    expect(contentTopPadding('agent', { columns: 100, rows: 40 })).toBe(0);
  });

  it('spaces the consent paragraphs from 22 rows, and counts those gaps in the room the dialog needs', () => {
    const paragraphs = ['one', 'two', 'three'];
    expect(consentParagraphGap({ columns: 100, rows: 21 })).toBe(0);
    expect(consentParagraphGap({ columns: 100, rows: 22 })).toBe(1);
    expect(consentRowsNeeded(paragraphs, { columns: 100, rows: 22 }) - consentRowsNeeded(paragraphs, { columns: 100, rows: 21 })).toBe(paragraphs.length - 1);
  });

  it('gives the Report chart rows only when twelve are free, and keeps a row for the scroll note when the lines overflow', () => {
    expect(reportLayout({ columns: 100, rows: 19 }).chartHeight).toBe(0);
    expect(reportLayout({ columns: 100, rows: 20 }).chartHeight).toBe(7);
    expect(reportLayout({ columns: 100, rows: 56 }).chartHeight).toBe(9);
    const { linesHeight } = reportLayout({ columns: 100, rows: 30 });
    expect(reportRows({ columns: 100, rows: 30 }, linesHeight)).toBe(linesHeight);
    expect(reportRows({ columns: 100, rows: 30 }, linesHeight + 1)).toBe(linesHeight - 1);
  });
});
