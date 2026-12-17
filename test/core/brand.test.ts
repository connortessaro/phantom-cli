import { describe, expect, it } from 'vitest';
import { wordmark } from '../../src/core/brand.mts';

const SMALLEST_TUI_WIDTH = 60 - 4;
const LARGEST_WIDTH_TESTED = 200;
const SHORTEST_BANNER_ROWS = 3;
const TALLEST_BANNER_ROWS = 11;
const MOST_COLUMNS_A_LETTER_NEEDS = 5;

const widths = Array.from({ length: LARGEST_WIDTH_TESTED - SMALLEST_TUI_WIDTH + 1 }, (_, index) => SMALLEST_TUI_WIDTH + index);
const bannerRowCounts = Array.from({ length: TALLEST_BANNER_ROWS - SHORTEST_BANNER_ROWS + 1 }, (_, index) => SHORTEST_BANNER_ROWS + index);

function inkGroups(lines: string[]): { start: number; end: number }[] {
  const columns = Math.max(...lines.map((line) => [...line].length));
  const inked = Array.from({ length: columns }, (_, x) => lines.some((line) => [...line][x] !== ' '));
  const groups: { start: number; end: number }[] = [];
  for (let x = 0; x < columns; x += 1) {
    if (!inked[x]) continue;
    const open = groups.at(-1);
    if (open && open.end === x - 1) open.end = x;
    else groups.push({ start: x, end: x });
  }
  return groups;
}

describe('the PHANTOM wordmark: every letter shows, at every size the TUI draws it', () => {
  it.each(bannerRowCounts)('with %i rows, at every width from 56 to 200, each line is exactly the width asked for', (rows) => {
    for (const width of widths) {
      const lengths = new Set(wordmark(width, rows).map((line) => [...line].length));
      expect([...lengths], `width ${width}`).toEqual([width]);
    }
  });

  it.each(bannerRowCounts)('with %i rows, at every width from 56 to 200, it is seven separate letters, none narrower than 5 columns', (rows) => {
    for (const width of widths) {
      const groups = inkGroups(wordmark(width, rows));
      expect(groups, `width ${width}`).toHaveLength(7);
      for (const group of groups) expect(group.end - group.start + 1, `width ${width}`).toBeGreaterThanOrEqual(MOST_COLUMNS_A_LETTER_NEEDS);
    }
  });

  it('starts at the left edge and ends at the right edge, so nothing is lost beyond either side', () => {
    for (const width of widths) {
      const groups = inkGroups(wordmark(width, 5));
      expect(groups[0]?.start, `width ${width}`).toBe(0);
      expect(groups.at(-1)?.end, `width ${width}`).toBe(width - 1);
    }
  });
});
