import { wordWrap } from '../core/wrap.mts';
import type { Size } from './step.mts';

export const CONSENT_SIDE_COLUMNS = 8;
export const SCREEN_CHROME_ROWS = 4;
const GAPS_FROM_ROWS = 22;
const TITLE_AND_BUTTON_ROWS = 3;

export const wrappedConsentParagraphs = (paragraphs: string[], columns: number): string[][] => paragraphs.map((paragraph) => wordWrap(paragraph, columns - CONSENT_SIDE_COLUMNS));

export function consentRowsNeeded(paragraphs: string[], size: Size): number {
  const lines = wrappedConsentParagraphs(paragraphs, size.columns).reduce((total, wrapped) => total + wrapped.length, 0);
  const gaps = size.rows >= GAPS_FROM_ROWS ? paragraphs.length - 1 : 0;
  return TITLE_AND_BUTTON_ROWS + lines + gaps;
}

export const consentFits = (paragraphs: string[], size: Size): boolean => consentRowsNeeded(paragraphs, size) <= size.rows - SCREEN_CHROME_ROWS;
