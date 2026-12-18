import { describe, expect, it } from 'vitest';
import { wordWrap } from '../../src/core/wrap.mts';

const SENTENCE = "PHANTOM keeps what you share for 90 days and uses it to improve its routing and models, and a copy stays on this computer.";

describe('wordWrap', () => {
  it.each(Array.from({ length: 70 }, (_, k) => k + 12))('at width %i: no line is wider, and the words come back in order', (width) => {
    const lines = wordWrap(SENTENCE, width);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(width);
    expect(lines.join(' ')).toBe(SENTENCE);
  });

  it('breaks as late as it can: a line only ends when the next word would not fit', () => {
    const width = 30;
    const lines = wordWrap(SENTENCE, width);
    lines.slice(0, -1).forEach((line, k) => {
      const nextWord = lines[k + 1].split(' ')[0];
      expect(line.length + 1 + nextWord.length).toBeGreaterThan(width);
    });
  });

  it('gives a single line back for text that fits, and none for no text', () => {
    expect(wordWrap('short text', 40)).toEqual(['short text']);
    expect(wordWrap('', 40)).toEqual([]);
  });

  it('puts a word longer than the width on a line of its own rather than losing it', () => {
    expect(wordWrap('see https://example.com/a/very/long/link now', 12)).toEqual(['see', 'https://example.com/a/very/long/link', 'now']);
  });
});
