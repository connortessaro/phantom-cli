import assert from 'node:assert/strict';
import { describe, it, expect, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { CONSENT_SIDE_COLUMNS, SCREEN_CHROME_ROWS, consentFits } from '../../src/workspace/layout.mts';
import { RoutingTab } from '../../src/workspace/routing.tsx';
import { CLAIMS } from '../../src/core/claims.mts';
import { wordWrap } from '../../src/core/wrap.mts';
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
  press(opened(signedInEnv(), size), ['shift-tab', 'down', 'down', 'down', 'down', { text: ' ' }]).state;

describe('the Improve AI model consent dialog is never shown cut off', () => {
  it.each(['0', '1'])('fits the sharing explanation at minimum size with DO_NOT_TRACK=%s', (flag) => {
    const size = TOO_SHORT;
    const env = { ...signedInEnv(), DO_NOT_TRACK: flag };
    const start = press(opened(env, size), ['shift-tab', 'down', 'down', 'down', 'down']).state;
    assert(start.tab === 'settings');
    const frame = render(<RoutingTab state={start} width={size.columns} />).lastFrame() ?? '';
    const help = (frame.split('IMPROVE AI MODEL').at(-1) ?? '').replaceAll('▎', ' ').replace(/\s+/g, ' ').trim();
    expect(help).toContain(flag === '1' ? 'DO_NOT_TRACK blocks uploads' : 'improve PHANTOM');
    expect(help).toContain('local copies');
    expect(wordWrap(help, size.columns - CONSENT_SIDE_COLUMNS).length).toBeLessThanOrEqual(2);
  });

  it.each(FITS)('fits the whole text and both buttons at $columns x $rows', (size) => {
    const state = toggleImproveAiModel(size);
    assert(state.tab === 'settings');
    expect(state.focus.at).toBe('consent');
    const frame = render(<RoutingTab state={state} width={size.columns} />).lastFrame() ?? '';
    expect(frame.split('\n').length).toBeLessThanOrEqual(size.rows - SCREEN_CHROME_ROWS);
    const visible = frame.replaceAll('▎', ' ').replace(/\s+/g, ' ');
    expect(visible).toContain((state.data.improveAiModelAsk.at(-1) ?? '').split(' ').slice(-3).join(' '));
    expect(frame).toContain('Turn on');
    expect(frame).toContain('Cancel');
    expect(visible).toMatch(/routing.*messages and tool results/i);
    expect(visible).toContain('PHANTOM keeps shared traces for up to ' + CLAIMS.improveAiModel.retentionDays + ' days');
  });

  it('does not open at 60 x 16, where the text cannot fit, and says why', () => {
    const state = toggleImproveAiModel(TOO_SHORT);
    expect(consentFits(state.data.improveAiModelAsk, TOO_SHORT)).toBe(false);
    expect(state.focus.at).toBe('setting');
    expect(state.transientStatus?.text).toContain('taller');
  });
});
