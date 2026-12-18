import assert from 'node:assert/strict';
import { describe, it, expect, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { SCREEN_CHROME_ROWS, consentFits } from '../../src/workspace/layout.mts';
import { RoutingTab } from '../../src/workspace/routing.tsx';
import { cleanDirs } from '../helpers/env.ts';
import { opened, plansEnv, press } from './helpers.ts';

afterEach(cleanDirs);

const FITS = [
  { columns: 80, rows: 18 },
  { columns: 80, rows: 24 },
  { columns: 100, rows: 30 },
  { columns: 190, rows: 56 },
];
const TOO_SHORT = { columns: 60, rows: 16 };

const signedInEnv = () => plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder', PHANTOM_API_KEY: 'sk-phantom-planted-consent-fit' });

const toggleImproveAiModel = (size: { columns: number; rows: number }) =>
  press(opened(signedInEnv(), size), ['tab', 'tab', 'down', 'down', 'down', 'down', { text: ' ' }]).state;

describe('the Improve AI model consent dialog is never shown cut off', () => {
  it.each(FITS)('fits the whole text and both buttons at $columns x $rows', (size) => {
    const state = toggleImproveAiModel(size);
    assert(state.tab === 'settings');
    expect(state.focus.at).toBe('consent');
    const frame = render(<RoutingTab state={state} width={size.columns} />).lastFrame() ?? '';
    expect(frame.split('\n').length).toBeLessThanOrEqual(size.rows - SCREEN_CHROME_ROWS);
    expect(frame.replaceAll('▎', ' ').replace(/\s+/g, ' ')).toContain((state.data.improveAiModelAsk.at(-1) ?? '').split(' ').slice(-3).join(' '));
    expect(frame).toContain('Turn on');
  });

  it('does not open at 60 x 16, where the text cannot fit, and says why', () => {
    const state = toggleImproveAiModel(TOO_SHORT);
    expect(consentFits(state.data.improveAiModelAsk, TOO_SHORT)).toBe(false);
    expect(state.focus.at).toBe('setting');
    expect(state.transientStatus?.text).toContain('taller');
  });
});
