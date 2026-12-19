import assert from 'node:assert/strict';
import { describe, it, expect, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { AccountsTab } from '../../src/workspace/accounts.tsx';
import { RoutingTab } from '../../src/workspace/routing.tsx';
import { cleanDirs } from '../helpers/env.ts';
import { opened, plansEnv, press } from './helpers.ts';

afterEach(cleanDirs);

const TALL = { columns: 190, rows: 56 };
const COMPACT = { columns: 100, rows: 24 };

const settingsFrame = (size: { columns: number; rows: number }) => {
  const state = press(opened(plansEnv(), size), ['shift-tab']).state;
  assert(state.tab === 'settings');
  return render(<RoutingTab state={state} width={size.columns - 4} />).lastFrame() ?? '';
};

const providersFrame = (size: { columns: number; rows: number }) => {
  const state = press(opened(plansEnv(), size), ['tab', 'tab']).state;
  assert(state.tab === 'providers');
  return render(<AccountsTab state={state} width={size.columns - 4} />).lastFrame() ?? '';
};

describe('tall windows fill with content instead of leaving the tab empty', () => {
  it('Settings shows one card per setting and explains how a request is routed', () => {
    const frame = settingsFrame(TALL);
    expect(frame).toContain('╭');
    expect(frame).toContain('HOW A REQUEST IS ROUTED');
    expect(frame).toContain('1  STANDARD');
    expect(frame).toContain('2  FRONTIER');
    expect(frame).toContain('glm-5.4');
    expect(frame).toContain('anthropic/claude-sonnet-5.5');
  });

  it('Settings keeps the plain rows in a compact window', () => {
    const frame = settingsFrame(COMPACT);
    expect(frame).not.toContain('╭');
    expect(frame).not.toContain('HOW A REQUEST IS ROUTED');
  });

  it('Providers lists where each tier routes and which providers can still be added', () => {
    const frame = providersFrame(TALL);
    expect(frame).toContain('ROUTING NOW');
    expect(frame).toContain('AVAILABLE TO ADD');
    expect(frame).toContain('OpenAI');
    expect(frame).toContain('Press a to add one.');
  });

  it('Providers does not offer a provider that is already in the list', () => {
    const state = press(opened(plansEnv(), TALL), ['tab', 'tab']).state;
    assert(state.tab === 'providers');
    const alreadyListed = state.data.providers.map((provider) => provider.name);
    const frame = render(<AccountsTab state={state} width={TALL.columns - 4} />).lastFrame() ?? '';
    const availableSection = frame.slice(frame.indexOf('AVAILABLE TO ADD'));
    for (const name of alreadyListed) expect(availableSection).not.toMatch(new RegExp(`^${name} {2,}`, 'm'));
  });

  it('Providers stays a single-line list in a compact window', () => {
    const frame = providersFrame(COMPACT);
    expect(frame).not.toContain('ROUTING NOW');
    expect(frame).not.toContain('AVAILABLE TO ADD');
  });
});
