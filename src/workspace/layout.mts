import { wordWrap } from '../core/wrap.mts';
import type { Tab } from './state.mts';

/**
 * Sizes and room on the screen. The reducer and the views both call these, so a key
 * can never move to a part the screen did not draw, or skip one it did.
 */

export type Size = { columns: number; rows: number };

/** The smallest window the workspace draws in; a smaller one shows only a note asking for room. */
export const MIN_COLUMNS = 60;
export const MIN_ROWS = 16;
export const tooSmall = (size: Size) => size.columns < MIN_COLUMNS || size.rows < MIN_ROWS;

/** The rows the tab bar and the key line take, two each, around a tab's content. */
export const SCREEN_CHROME_ROWS = 4;

const SPARE_ROW_FROM_ROWS = 24;

/** 1 when the window is tall enough to spend a row on space between parts, else 0. */
export const spareRow = (size: Size): number => (size.rows >= SPARE_ROW_FROM_ROWS ? 1 : 0);

/** The blank rows above a tab's content. Agent opens with its own banner, so it gets none. */
export const contentTopPadding = (tab: Tab, size: Size): number => (tab === 'agent' ? 0 : spareRow(size));

export const reportWidth = (size: Size) => Math.max(20, size.columns - 4);

/** How the Report tab shares its rows: the chart, when there is room for one, and the report lines. */
export function reportLayout(size: Size) {
  const bodyRows = Math.max(6, size.rows - SCREEN_CHROME_ROWS - contentTopPadding('report', size));
  const kpiRows = size.columns >= 80 ? 2 : 3;
  const headerRows = 2 + kpiRows;
  const free = Math.max(3, bodyRows - headerRows);
  const chartHeight = free >= 12 ? Math.min(9, Math.max(7, Math.floor(free * 0.45))) : 0;
  const chartGap = chartHeight > 0 ? 1 : 0;
  const linesHeight = Math.max(2, free - chartHeight - chartGap);
  return { chartHeight, linesHeight };
}

/** The report lines shown at once: one row goes to the scroll note when they do not all fit. */
export function reportRows(size: Size, lineCount: number) {
  const { linesHeight } = reportLayout(size);
  return lineCount > linesHeight ? linesHeight - 1 : linesHeight;
}

export const CONSENT_SIDE_COLUMNS = 8;
const CONSENT_GAPS_FROM_ROWS = 22;
const CONSENT_TITLE_AND_BUTTON_ROWS = 3;

/** The blank rows between two paragraphs of the Improve AI model dialog. */
export const consentParagraphGap = (size: Size): number => (size.rows >= CONSENT_GAPS_FROM_ROWS ? 1 : 0);

export const wrappedConsentParagraphs = (paragraphs: string[], columns: number): string[][] => paragraphs.map((paragraph) => wordWrap(paragraph, columns - CONSENT_SIDE_COLUMNS));

export function consentRowsNeeded(paragraphs: string[], size: Size): number {
  const lines = wrappedConsentParagraphs(paragraphs, size.columns).reduce((total, wrapped) => total + wrapped.length, 0);
  return CONSENT_TITLE_AND_BUTTON_ROWS + lines + consentParagraphGap(size) * (paragraphs.length - 1);
}

/** Whether the whole dialog, every paragraph and both buttons, fits: it never opens cut off. */
export const consentFits = (paragraphs: string[], size: Size): boolean => consentRowsNeeded(paragraphs, size) <= size.rows - SCREEN_CHROME_ROWS;
