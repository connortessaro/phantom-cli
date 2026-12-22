import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { localConfigPath } from '../../src/local/config.mts';
import type { Report } from '../../src/local/report.mts';
import { readWorkspace, reportLines } from '../../src/workspace/data.mts';
import {
  commandDone,
  hintText,
  oauthCancelled,
  resized,
  resultText,
  startState,
  step,
  withData,
  withModels,
} from '../../src/workspace/step.mts';
import { tierOptions } from '../../src/workspace/picker.mts';
import type { Effect, WorkspaceState } from '../../src/workspace/state.mts';
import { reportLayout, reportWidth } from '../../src/workspace/layout.mts';
import { cleanDirs, tenv } from '../helpers/env.ts';
import { INSTALLED, PLANS, SAVED_KEYS, opened, plansEnv, press, type Press } from './helpers.ts';

afterEach(cleanDirs);

const ran = (effects: Effect[]) => effects.filter((e) => e.type === 'run' || e.type === 'run-with-input' || e.type === 'start-oauth');
const providers = (...keys: Press[]): Press[] => ['tab', 'tab', ...keys];
const settings = (...keys: Press[]): Press[] => ['shift-tab', ...keys];
const reportTab = (...keys: Press[]): Press[] => ['tab', 'down', ...keys];

const signedIn = (state: WorkspaceState): WorkspaceState => ({
  ...state,
  data: { ...state.data, providers: state.data.providers.map((p) => (p.kind === 'openai-chatgpt' ? { ...p, from: 'person@example.com', state: { ready: true, kind: 'signed-in' } } : p)) },
});

describe('the workspace reducer: 3-layer navigation & leaving', () => {
  it('Tab and Shift+Tab walk all four tabs cleanly, Esc returns to Agent and never exits, q quits', () => {
    const env = plansEnv();
    const visited = [];
    let state = opened(env);
    for (let k = 0; k < 4; k++) {
      state = step(state, { key: 'tab' }).state;
      visited.push(state.tab);
    }
    expect(visited).toEqual(['report', 'providers', 'settings', 'agent']);
    expect(press(opened(env), ['shift-tab']).state.tab).toBe('settings');
    expect(press(opened(env), ['shift-tab', 'shift-tab']).state.tab).toBe('providers');

    expect(press(opened(env), ['escape']).effects).toEqual([]);
    expect(press(opened(env), ['tab', 'tab', 'escape']).state.tab).toBe('agent');
    expect(press(opened(env), ['tab', 'tab', 'escape']).effects).toEqual([]);
    expect(press(opened(env), [{ text: 'q' }]).effects).toEqual([{ type: 'exit', code: 0 }]);
    expect(press(opened(env), ['tab', { text: 'q' }]).effects).toEqual([{ type: 'exit', code: 0 }]);
  });

  it('cycles through tabs with arrows and returns from the range to tab navigation', () => {
    const start = opened(plansEnv());
    expect(press(start, ['right']).state.tab).toBe('report');
    expect(press(start, ['right', 'right']).state.tab).toBe('providers');
    expect(press(start, ['left']).state.tab).toBe('settings');
    expect(press(start, ['right', 'right', 'right', 'right']).state.tab).toBe('agent');
    expect(press(start, ['right', 'down', 'right', 'up', 'left']).state.tab).toBe('agent');
  });

  it('Ctrl+C leaves with 130 from anywhere, even while a command runs', () => {
    const env = plansEnv();
    expect(press(opened(env), ['tab', 'ctrl-c']).effects).toEqual([{ type: 'exit', code: 130 }]);
    const busy: WorkspaceState = { ...opened(env), activity: { kind: 'running', argv: ['settings', 'key', 'rm', 'zai'], addingProvider: null } };
    expect(press(busy, ['escape', { text: 'q' }, 'enter']).effects).toEqual([]);
    expect(press(busy, ['ctrl-c']).effects).toEqual([{ type: 'exit', code: 130 }]);
  });

  it('? opens Help overlay at any tab root, and Esc closes it without quitting', () => {
    const state = opened(plansEnv());
    const openedHelp = press(state, providers({ text: '?' }));
    expect(openedHelp.state.focus.at).toBe('help');
    expect(press(openedHelp.state, [{ text: 'q' }]).effects).toEqual([]);
    const closed = press(openedHelp.state, ['escape']);
    expect(closed.state.focus).toEqual({ at: 'provider', account: 'chatgpt' });
    expect(closed.state.tab).toBe('providers');
  });

  it('below 60 columns or 16 rows no action runs; Esc and q leave with 0, Ctrl+C leaves with 130', () => {
    const env = plansEnv();
    for (const size of [{ columns: 59, rows: 40 }, { columns: 120, rows: 15 }]) {
      const small = opened(env, size);
      expect(press(small, ['tab', 'enter', { text: 'r' }]).effects).toEqual([]);
      expect(press(small, ['escape']).effects).toEqual([{ type: 'exit', code: 0 }]);
      expect(press(small, [{ text: 'q' }]).effects).toEqual([{ type: 'exit', code: 0 }]);
      expect(press(small, ['ctrl-c']).effects).toEqual([{ type: 'exit', code: 130 }]);
    }
  });

  it('r reads the files again at tab root, and does not run inside text inputs', () => {
    const env = plansEnv();
    expect(press(opened(env), [{ text: 'r' }]).effects).toEqual([{ type: 'reload' }]);
    expect(press(opened(env), providers({ text: '/' }, { text: 'r' })).effects).toEqual([]);
  });
});

describe('the workspace reducer: routing controls', () => {
  it('uses the same routing actions as the CLI', () => {
    const data = readWorkspace(plansEnv(), INSTALLED);
    const state = startState(data, { columns: 80, rows: 24 });
    expect(step(state, { text: 'p' }).effect).toEqual({ type: 'run', argv: ['pause', '--table'] });
    expect(step(state, { text: 'o' }).effect).toEqual({ type: 'run', argv: ['off', '--table'] });
    const paused = withData(state, { ...data, live: { ...data.live, mode: 'paused', paused: true } });
    expect(step(paused, { text: 'p' }).effect).toEqual({ type: 'run', argv: ['resume', '--table'] });
    const off = withData(state, { ...data, live: { ...data.live, mode: 'off' } });
    expect(step(off, { text: 'o' }).effect).toEqual({ type: 'run', argv: ['on', '--table'] });
    expect(step(off, { text: 'p' }).effect).toEqual({ type: 'none' });
    expect(hintText(off)).toContain('o on for all');
    expect(step(off, { key: 'enter' }).effect).toEqual({ type: 'none' });
  });
});

describe('the workspace reducer: Agent', () => {
  it('Enter and 1-4 review installed agents, skipping uninstalled ones', () => {
    const env = plansEnv({ AI_GATEWAY_API_KEY: 'fixture-provider-key' });
    expect(press(opened(env), ['enter']).effects).toEqual([{ type: 'review-connection', agent: 'pi' }]);
    expect(press(opened(env), ['down', 'enter']).effects).toEqual([]);
    expect(press(opened(env), ['down', 'down', 'enter']).effects).toEqual([{ type: 'review-connection', agent: 'claude' }]);
    expect(press(opened(env), [{ text: '3' }]).effects).toEqual([{ type: 'review-connection', agent: 'claude' }]);
    expect(press(opened(env), [{ text: '2' }]).effects).toEqual([]);
  });

  it('focuses the installed agent and sends Enter to the missing provider', () => {
    const state = startState(readWorkspace(plansEnv(), bin => bin === 'codex'), { columns: 80, rows: 24 });
    expect(state.focus).toEqual({ at: 'agent', agent: 'codex' });
    const started = press(state, ['enter']);
    expect(started.effects).toEqual([]);
    expect(started.state).toMatchObject({ tab: 'providers', preferredAgent: 'codex', focus: { at: 'provider', account: 'gateway' } });
  });

  it('unconfigured Agent lands on Set up: Enter jumps to Providers when no account is ready, or Settings when one is', () => {
    const empty = startState(readWorkspace(tenv({ NO_COLOR: '1' }), INSTALLED), { columns: 120, rows: 40 });
    expect(empty.focus).toEqual({ at: 'set-up' });
    expect(press(empty, ['enter']).state.tab).toBe('providers');
    expect(press(empty, settings('enter')).state.focus.at).toBe('add-provider');
    const setup = press(empty, [{ text: '3' }]);
    expect(setup.effects).toEqual([]);
    expect(setup.state).toMatchObject({ tab: 'providers', preferredAgent: 'claude' });

    const withKey = startState(readWorkspace(tenv({ NO_COLOR: '1', ANTHROPIC_API_KEY: 'planted-anthropic' }), INSTALLED), { columns: 120, rows: 40 });
    expect(withKey.focus).toEqual({ at: 'agent', agent: 'pi' });
    expect(press(withKey, ['enter']).effects).toEqual([{ type: 'review-connection', agent: 'pi' }]);
  });

  it('lists detected-only agents in data without including them in the 1-4 launch cursor', () => {
    const env = plansEnv();
    const state = startState(readWorkspace(env, (bin) => INSTALLED(bin) || bin === 'gemini'), { columns: 120, rows: 40 });
    expect(state.data.agents.map((agent) => agent.agent)).toEqual(['pi', 'opencode', 'claude', 'codex', 'gemini']);
    expect(press(state, [{ text: '5' }]).effects).toEqual([]);
    expect(press(state, ['down', 'down', 'down', 'down']).state.focus).toEqual({ at: 'tier', row: 'standard' });
  });

  it('moves from Codex into both models and back without launching or saving on Escape', () => {
    const state = startState(readWorkspace(bothConnected(), bin => bin === 'codex'), { columns: 60, rows: 16 });
    const picker = press(state, ['down', 'down', 'down', 'enter']);
    expect(picker.effects).toEqual([{ type: 'load-models' }]);
    expect(picker.state).toMatchObject({ tab: 'agent', focus: { at: 'model-picker', row: 'frontier', option: state.data.routing.frontier } });
    const back = press(withModels(picker.state, MODELS), [{ text: 'glm' }, 'escape']);
    expect(back.effects).toEqual([]);
    expect(back.state.focus).toEqual({ at: 'tier', row: 'frontier' });
    expect(press(back.state, ['up', 'up']).state.focus).toEqual({ at: 'agent', agent: 'codex' });
  });

  it.each(['standard', 'frontier'] as const)('saves just the %s default and keeps Home focus', (row) => {
    const state = withModels(opened(bothConnected()), MODELS);
    const selected = press(state, ['down', 'down', 'down', 'down', ...(row === 'frontier' ? ['down' as const] : []), 'enter', { text: 'glm-5.3' }, 'enter']);
    const argv = ['settings', '--' + row, 'zai:glm-5.3'];
    expect(selected.effects).toEqual([{ type: 'run', argv }]);
    const done = commandDone(selected.state, state.data, { argv, code: 0, output: '' });
    expect(done).toMatchObject({ tab: 'agent', focus: { at: 'tier', row }, transientStatus: { tone: 'good' } });
    expect(press(done, [{ text: '1' }]).effects).toEqual([{ type: 'review-connection', agent: 'pi' }]);
  });

  it('keeps the other recommendation when saving a first model from Home', () => {
    const state = withModels(opened(tenv({ ANTHROPIC_API_KEY: 'fixture' })), {
      status: 'ready',
      options: [{ value: 'anthropic:claude-haiku-4-5', label: 'claude-haiku-4-5', hint: 'Anthropic' }],
      problems: [],
    });
    expect(state.data.recommended).toBe(true);
    const chosen = press(state, [{ text: 'm' }, 'down', 'enter', { text: 'haiku' }, 'enter']);
    const argv = ['settings', '--standard', state.data.routing.standard, '--frontier', 'anthropic:claude-haiku-4-5'];
    expect(chosen.effects).toEqual([{ type: 'run', argv }]);
    expect(commandDone(chosen.state, state.data, { argv, code: 0, output: '' }).transientStatus?.text).toBe('✓ Saved both defaults');
  });

  it('respects an explicit file pin even when it matches the current default', () => {
    const env = bothConnected();
    mkdirSync(env.HOME + '/.agents');
    writeFileSync(env.HOME + '/.agents/phantom.toml', 'standard = "zai:glm-5.4"');
    const locked = press(opened(env), ['down', 'down', 'down', 'down', 'enter']);
    expect(locked.effects).toEqual([]);
    expect(locked.state.transientStatus?.text).toContain('~/.agents/phantom.toml');
    expect(press(locked.state, ['down', 'enter']).effects).toEqual([{ type: 'load-models' }]);
  });
});

describe('the workspace reducer: Report', () => {
  it('switches ranges with ←→ after ↓ focuses Range', () => {
    const env = plansEnv();
    const onReport = press(opened(env), reportTab()).state;
    expect(onReport.focus).toEqual({ at: 'range' });
    expect(onReport.usageDays).toBe('1');
    expect(step(onReport, { key: 'right' }).state.usageDays).toBe('7');
    expect(press(onReport, ['right', 'right']).state.usageDays).toBe('30');
    expect(press(onReport, ['left']).state.usageDays).toBe('30');
  });

  const busyReport: Report = {
    since: null,
    requests: 90,
    from: '2026-12-06T03:00:00.000Z',
    to: '2026-12-06T16:00:00.000Z',
    tiers: { standard: 36, frontier: 54 },
    models: Array.from({ length: 8 }, (_, k) => ({ account: 'gateway', model: `vendor/model-${k}`, requests: 15, measured_requests: 15, tokens_in: 500_000, tokens_out: 30_000, total_ms_p50: 2200, total_ms_p95: 3600, first_byte_ms_p50: 600 })),
    reasons: ['short', 'long', 'tools'].map((reason) => ({ reason, requests: 30 })),
    conversations: { count: 23, started_on_frontier: 5, moved_up: 4, came_back_down: 1 },
    failures: [],
  };
  const busy = (size: { columns: number; rows: number }): WorkspaceState => {
    const state = opened(plansEnv(), size);
    return { ...state, data: { ...state.data, usage: { '1': busyReport, '7': busyReport, '30': busyReport } } };
  };
  const lastTop = (size: { columns: number; rows: number }) => reportLines(busyReport, reportWidth(size)).length - (reportLayout(size).linesHeight - 1);

  it('↓ from range scrolls a report taller than the window, Esc returns to range first then Agent', () => {
    const size = { columns: 80, rows: 24 };
    expect(lastTop(size)).toBeGreaterThan(0);
    expect(press(busy(size), reportTab('down')).state.focus).toEqual({ at: 'lines', top: 0 });
    expect(press(busy(size), reportTab('down', 'down', 'down')).state.focus).toEqual({ at: 'lines', top: 2 });
    const pastTheEnd = Array<Press>(lastTop(size) + 10).fill('down');
    expect(press(busy(size), reportTab('down', ...pastTheEnd)).state.focus).toEqual({ at: 'lines', top: lastTop(size) });
    expect(press(busy(size), reportTab('down', 'down', 'up', 'up')).state.focus).toEqual({ at: 'range' });
    expect(press(busy(size), reportTab('down', 'escape')).state.focus).toEqual({ at: 'range' });
    expect(press(busy(size), reportTab('down', 'escape', 'escape')).state.tab).toBe('agent');
  });

  it('a report that fits leaves ↓ on range, and resize keeps end in view', () => {
    expect(press(busy({ columns: 120, rows: 80 }), reportTab('down')).state.focus).toEqual({ at: 'range' });
    const size = { columns: 80, rows: 24 };
    const atEnd = press(busy(size), reportTab('down', ...Array<Press>(lastTop(size)).fill('down'))).state;
    const taller = { columns: 80, rows: 30 };
    expect(resized(atEnd, taller).focus).toEqual({ at: 'lines', top: lastTop(taller) });
    expect(resized(atEnd, { columns: 120, rows: 80 }).focus).toEqual({ at: 'range' });
  });
});

describe('the workspace reducer: a local.json that does not read', () => {
  it('offers no rows on Providers and does not start an agent', () => {
    const env = plansEnv();
    writeFileSync(localConfigPath(env), '{ not json');
    const state = opened(env);
    expect(state.data.problem).toContain('local.json');
    expect(press(state, ['enter']).state.tab).toBe('providers');
    expect(press(state, providers('enter', { text: 'x' }, 'enter')).effects).toEqual([]);
    expect(readWorkspace(env, INSTALLED).providers).toEqual([]);
  });
});

describe('the workspace reducer: Providers', () => {
  it('Connect via Enter/actions or hotkey c runs key set --stdin and keeps no copy', () => {
    const key = 'planted-typed-zai-placeholder';
    const { state, effects } = press(opened(plansEnv()), providers('down', 'enter', 'enter', { text: key }, 'enter'));
    expect(effects).toEqual([{ type: 'run-with-input', argv: ['settings', 'key', 'set', 'zai', '--stdin'], input: key }]);
    expect(JSON.stringify(state)).not.toContain(key);
    expect(state.activity).toEqual({ kind: 'running', argv: ['settings', 'key', 'set', 'zai', '--stdin'], addingProvider: null });

    const viaHotkey = press(opened(plansEnv()), providers('down', { text: 'c' }, { text: key }, 'enter'));
    expect(viaHotkey.effects).toEqual([{ type: 'run-with-input', argv: ['settings', 'key', 'set', 'zai', '--stdin'], input: key }]);
  });

  it('/ enters filter without typing /, Esc clears non-empty filter before leaving Providers', () => {
    const env = plansEnv({}, SAVED_KEYS);
    const filtered = press(opened(env), providers({ text: '/' }, { text: 'gate' }));
    expect(filtered.state.focus).toEqual({ at: 'filter' });
    expect(filtered.state.providerFilter).toBe('gate');
    expect(press(filtered.state, ['enter', { text: 'x' }, 'right', 'enter']).effects).toEqual([{ type: 'run', argv: ['settings', 'key', 'rm', 'gateway'] }]);

    const cleared = press(filtered.state, ['escape']);
    expect(cleared.state.providerFilter).toBe('');
    const exitedFilter = press(cleared.state, ['escape']);
    expect(exitedFilter.state.focus).toEqual({ at: 'provider', account: 'chatgpt' });
  });

  it('Use Keychain via k or action asks for service name and runs key use-keychain', () => {
    const { effects } = press(opened(plansEnv()), providers('down', { text: 'k' }, { text: 'zai-api-key' }, 'enter'));
    expect(effects).toEqual([{ type: 'run', argv: ['settings', 'key', 'use-keychain', 'zai', '--service', 'zai-api-key'] }]);
  });

  it('Esc in the key box runs nothing and forgets what was typed; Enter on an empty box runs nothing', () => {
    const key = 'planted-abandoned-placeholder';
    const { state, effects } = press(opened(plansEnv()), providers('down', 'enter', 'enter', { text: key }, 'escape', { text: 'c' }, 'enter'));
    expect(effects).toEqual([]);
    expect(JSON.stringify(state)).not.toContain(key);
  });

  it('Remove is offered only to a saved-key account, not env or unconfigured', () => {
    const env = plansEnv({}, { ...PLANS, accounts: { ...PLANS.accounts, zai: { provider: 'zai-coding-plan', signIn: null, host: null } } });
    expect(press(opened(env), providers('down', { text: 'x' })).effects).toEqual([]);
    expect(press(opened(env), providers('down', 'down', { text: 'x' })).effects).toEqual([]);
    expect(press(opened(plansEnv({}, SAVED_KEYS)), providers('down', 'down', { text: 'x' }, 'right', 'enter')).effects).toEqual([{ type: 'run', argv: ['settings', 'key', 'rm', 'gateway'] }]);
  });

  it('Remove asks first, with Keep key chosen: Enter and Esc keep the key, and only choosing Remove key deletes it', () => {
    const asked = press(opened(plansEnv({}, SAVED_KEYS)), providers('down', 'down', { text: 'x' }));
    expect(asked.effects).toEqual([]);
    expect(asked.state.focus).toEqual({ at: 'confirm-account', account: 'gateway', action: 'remove', highlighted: 'cancel' });
    for (const keep of ['enter', 'escape'] as const) {
      const kept = press(asked.state, [keep]);
      expect(kept.effects).toEqual([]);
      expect(kept.state.focus).toEqual({ at: 'provider', account: 'gateway' });
    }
    expect(press(asked.state, ['right', 'left', 'enter']).effects).toEqual([]);
    const removed = press(asked.state, ['right', 'enter']);
    expect(removed.effects).toEqual([{ type: 'run', argv: ['settings', 'key', 'rm', 'gateway'] }]);
    expect(removed.state.focus).toEqual({ at: 'provider', account: 'gateway' });
    expect(press(asked.state, [{ text: 'x' }, { text: 'q' }]).effects).toEqual([]);
  });

  it('OAuth sign-in starts in-TUI cancellable session and Esc emits cancel-oauth cleanly', () => {
    const env = plansEnv();
    const startChatgpt = press(opened(env), providers('enter', 'enter'));
    expect(startChatgpt.effects).toEqual([{ type: 'start-oauth', account: 'chatgpt', label: 'ChatGPT plan' }]);
    expect(startChatgpt.state.activity).toEqual({ kind: 'signing-in', account: 'chatgpt', label: 'ChatGPT plan', addingProvider: null });

    const cancel = step(startChatgpt.state, { key: 'escape' });
    expect(cancel.effect).toEqual({ type: 'cancel-oauth' });
    expect(oauthCancelled(cancel.state).activity).toEqual({ kind: 'idle' });

    expect(press(signedIn(opened(env)), providers('enter', 'enter')).effects).toEqual([]);
    expect(press(signedIn(opened(env)), providers('enter', 'enter', 'right', 'enter')).effects).toEqual([{ type: 'run', argv: ['settings', 'chatgpt', 'logout'] }]);
  });

  it('removing a focused row safely lands on a valid row', () => {
    const env = plansEnv();
    const started = press(opened(env), providers('down', 'down', { text: 'k' }, { text: 'svc' }, 'enter')).state;
    const after = commandDone(started, readWorkspace(env, INSTALLED), { argv: ['settings', 'key', 'rm', 'gateway'], code: 0, output: 'Removed.' });
    expect(after.activity).toEqual({ kind: 'idle' });
    expect(after.transientStatus).toEqual({ text: '✓ Removed', tone: 'good' });
    const gone = { ...after.data, providers: after.data.providers.filter((p) => p.name !== 'zai') };
    expect(withData({ ...after, tab: 'providers', focus: { at: 'action', account: 'zai', action: 'remove' } }, gone).focus).toEqual({ at: 'provider', account: 'chatgpt' });
  });
});

const MODELS = {
  status: 'ready' as const,
  options: [
    { value: 'zai:glm-5.4', label: 'glm-5.4', hint: 'Z.ai' },
    { value: 'zai:glm-5.3', label: 'glm-5.3', hint: 'Z.ai' },
    { value: 'zai:glm-5.3-flash', label: 'glm-5.3-flash', hint: 'Z.ai' },
    { value: 'gateway:anthropic/claude-sonnet-5.5', label: 'anthropic/claude-sonnet-5.5', hint: 'Vercel AI Gateway' },
  ],
  problems: [],
};

const bothConnected = () => plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder' });
const settingsOpen = (env = bothConnected()) => withModels(press(opened(env), settings()).state, MODELS);

describe('the workspace reducer: Settings instant-save', () => {
  it('picking Standard or Frontier instant-saves that tier immediately', () => {
    const { effects } = press(settingsOpen(), ['enter', { text: 'glm-5.3' }, 'enter']);
    expect(ran(effects)).toEqual([{ type: 'run', argv: ['settings', '--standard', 'zai:glm-5.3'] }]);
  });

  it('sorts Standard cheap/fast-first and Frontier flagship-first', () => {
    const sortedStd = tierOptions(settingsOpen(), 'standard').map((o) => o.value);
    expect(sortedStd[0]).toBe('zai:glm-5.3-flash');
  });

  it('Enter and Space save settings, arrows only navigate', () => {
    expect(ran(press(settingsOpen(), ['down', 'down', 'enter']).effects)).toEqual([{ type: 'run', argv: ['settings', '--sensitivity', 'conservative'] }]);
    for (const count of [2, 3, 4]) {
      const row = press(settingsOpen(), Array<Press>(count).fill('down')).state;
      expect(press(row, ['right']).effects).toEqual([]);
      expect(press(row, ['left']).effects).toEqual([]);
    }
    expect(ran(press(settingsOpen(), ['down', 'down', 'down', { text: ' ' }]).effects)).toEqual([{ type: 'run', argv: ['settings', '--log', 'off'] }]);
  });

  it('Improve AI model off instant-saves; turning on needs no sign-in and shows the Cancel-default consent modal', () => {
    const ask = press(settingsOpen(), ['down', 'down', 'down', 'down', { text: ' ' }]);
    expect(ran(ask.effects)).toEqual([]);
    expect(ask.state.focus).toEqual({ at: 'consent', highlighted: 'cancel' });
    expect(ran(press(ask.state, ['enter']).effects)).toEqual([]);
    expect(ran(press(ask.state, ['right', 'enter']).effects)).toEqual([{ type: 'run', argv: ['settings', '--improve-ai-model', 'on'] }]);

    const sharingOn = plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder' }, { ...PLANS, improveAiModel: true });
    expect(ran(press(settingsOpen(sharingOn), ['down', 'down', 'down', 'down', { text: ' ' }]).effects)).toEqual([
      { type: 'run', argv: ['settings', '--improve-ai-model', 'off'] },
    ]);
  });

  it('Enter on a tier whose own provider has no key opens that provider to paste the key, not the whole provider list', () => {
    const env = plansEnv({ ZAI_API_KEY: '', AI_GATEWAY_API_KEY: '' });
    const opened_ = press(opened(env), settings('enter'));
    expect(opened_.state.tab).toBe('providers');
    expect(opened_.state.focus).toMatchObject({ at: 'key-entry', account: 'zai', purpose: 'key' });
    expect(hintText(press(opened(env), settings()).state)).toContain('↵ connect Z.AI Coding Plan');
    const frontier = press(opened(env), settings('down', 'enter'));
    expect(frontier.state.focus).toMatchObject({ at: 'key-entry', account: 'gateway', purpose: 'key' });
  });

  it('saving a typed model that is not in the loaded list says so in the status, and a listed model does not', () => {
    const env = plansEnv();
    const state = withModels(settingsOpen(env), { status: 'ready', options: [{ value: 'zai:glm-5.4', label: 'glm-5.4' }], problems: [] });
    const done = (value: string) => commandDone(state, readWorkspace(env, INSTALLED), { argv: ['settings', '--frontier', value], code: 0, output: '' }).transientStatus;
    expect(done('zai:glm-9-custom')).toEqual({ text: '! Saved, Frontier model not in list', tone: 'warn' });
    expect(done('zai:glm-5.4')).toEqual({ text: '✓ Saved Frontier', tone: 'good' });
  });

  it('before any tiers are saved, holds pendingTiers until both Standard & Frontier are picked, then writes pair', () => {
    const fresh = withModels(press(opened(tenv({ NO_COLOR: '1', ZAI_API_KEY: 'planted-zai-placeholder' })), settings()).state, MODELS);
    const first = press(fresh, ['enter', { text: 'glm-5.3' }, 'enter']);
    expect(ran(first.effects)).toEqual([]);
    expect(first.state.pendingTiers).toEqual({ standard: 'zai:glm-5.3' });
    expect(first.state.focus).toEqual({ at: 'setting', row: 'frontier' });

    const second = press(first.state, ['enter', { text: 'glm-5.4' }, 'enter']);
    expect(ran(second.effects)).toEqual([{ type: 'run', argv: ['settings', '--standard', 'zai:glm-5.3', '--frontier', 'zai:glm-5.4'] }]);
  });

  it('asks for models the first time the model picker opens and reloads after a command completes', () => {
    const env = plansEnv();
    const first = press(opened(env), settings('enter'));
    expect(first.effects).toEqual([{ type: 'load-models' }]);
    const after = commandDone(first.state, readWorkspace(env, INSTALLED), { argv: ['settings', 'key', 'rm', 'zai'], code: 0, output: '' });
    expect(press({ ...after, tab: 'settings', focus: { at: 'setting', row: 'frontier' } }, ['enter']).effects).toEqual([{ type: 'load-models' }]);
  });

  it('takes typed account:model when live list fails, only on ready accounts', () => {
    const state = withModels(settingsOpen(), { status: 'ready', options: [], problems: ['Could not load Vercel AI Gateway.'] });
    expect(ran(press(state, ['down', 'enter', { text: 'gateway:anthropic/claude-opus-5.5' }, 'enter']).effects)).toEqual([
      { type: 'run', argv: ['settings', '--frontier', 'gateway:anthropic/claude-opus-5.5'] },
    ]);
    expect(ran(press(state, ['down', 'enter', { text: 'nowhere:model' }, 'enter']).effects)).toEqual([]);
  });
});

describe('provider navigation', () => {
  it('← opens the provider list, ↑↓ picks another provider, → goes back to its models, and Enter saves that model', () => {
    const chosen = press(settingsOpen(), ['enter', 'left', 'up', 'right', 'enter']);
    expect(ran(chosen.effects)).toEqual([{ type: 'run', argv: ['settings', '--standard', 'gateway:anthropic/claude-sonnet-5.5'] }]);
  });

  it.each([
    ['glm-5.3', 'zai:glm-5.3'],
    ['claude-sonnet', 'gateway:anthropic/claude-sonnet-5.5'],
  ])('searching for %s selects the matching provider and model', (query, value) => {
    const result = press(settingsOpen(), ['enter', { text: query }]);
    expect(result.state.focus).toMatchObject({ at: 'model-picker', option: value });
  });
});

describe('the result box headline and paste protection', () => {
  const result = (code: number, output: string) => ({ argv: ['settings', 'key', 'set', 'zai', '--stdin'], code, output });

  it('names saved rows on success and error line on failure', () => {
    const saved = { argv: ['settings', '--frontier', 'zai:glm-5.3', '--log', 'off'], code: 0, output: 'Wrote local.json.\nFrontier: glm-5.3 on zai\nRequest log: off.\n' };
    expect(resultText(saved).headline).toBe('Saved Frontier and Local request log.');
    expect(resultText({ argv: ['settings', '--standard', 'zai:x'], code: 1, output: 'phantom: zai has no model "x".\n' }).headline).toBe('phantom: zai has no model "x".');
    expect(resultText(result(0, '')).headline).toBe('Done.');
    expect(resultText(result(2, '\n')).headline).toBe('Stopped with exit code 2.');
  });

  it('refuses multi-line paste in the key box without corrupting existing text', () => {
    const base = opened(plansEnv());
    const inBox: WorkspaceState = { ...base, tab: 'providers', focus: { at: 'key-entry', account: 'zai', purpose: 'key', text: 'sk-a', origin: { from: 'provider' } } };
    expect(step(inBox, { text: 'line1\nline2' }).state.focus).toEqual(inBox.focus);
    expect(step(inBox, { text: 'bc\n' }).state.focus).toEqual({ at: 'key-entry', account: 'zai', purpose: 'key', text: 'sk-abc', origin: { from: 'provider' } });
  });
});

describe('the workspace reducer: adding a provider and picking its model', () => {
  it.each(['anthropic', 'openai'])('finds %s in the catalog and keeps the query on back', (name) => {
    const found = press(opened(plansEnv()), providers({ text: '/' }, { text: name })).state;
    expect(found.focus).toMatchObject({ at: 'add-provider', option: name });
    const prompt = press(found, ['enter']).state;
    expect(prompt.focus).toMatchObject({ at: 'key-entry', account: name });
    expect(press(prompt, ['escape']).state.focus).toEqual(found.focus);
  });

  it('pressing a in Providers opens grouped provider list with OAuth and catalog providers, preserving filter on Esc', () => {
    const { state } = press(opened(plansEnv()), providers({ text: '/' }, { text: 'gate' }, 'enter', { text: 'a' }));
    expect(state.focus.at).toBe('add-provider');
    const names = state.data.connectable.map((c) => c.name);
    expect(names).not.toContain('phantom');
    expect(names).toContain('chatgpt');
    expect(names).toContain('anthropic');
    expect(names).toContain('deepseek');
    expect(names).toContain('openai');
    const backed = press(state, ['escape']);
    expect(backed.state.providerFilter).toBe('gate');
  });

  it('Ctrl+K toggles API key <-> Keychain in the add-provider key box without Tab stealing focus', () => {
    const key = 'sk-deepseek-test-key-placeholder';
    const picked = press(opened(plansEnv()), providers({ text: 'a' }, { text: 'deepseek' }, 'enter'));
    expect(picked.state.focus).toMatchObject({ at: 'key-entry', account: 'deepseek', purpose: 'key' });
    const ignoredTab = press(picked.state, ['tab']);
    expect(ignoredTab.state.focus).toMatchObject({ at: 'key-entry', purpose: 'key' });

    const toggled = press(picked.state, ['ctrl-k', { text: 'my-service' }, 'enter']);
    expect(toggled.effects).toEqual([{ type: 'run', argv: ['settings', 'key', 'use-keychain', 'deepseek', '--service', 'my-service'] }]);
    expect(toggled.state.activity).toMatchObject({ kind: 'running', addingProvider: 'deepseek' });

    const savedKey = press(picked.state, [{ text: key }, 'enter']);
    expect(savedKey.effects).toEqual([{ type: 'run-with-input', argv: ['settings', 'key', 'set', 'deepseek', '--stdin'], input: key }]);
    expect(savedKey.state.activity).toMatchObject({ kind: 'running', addingProvider: 'deepseek' });
  });

  it('after connecting a provider, offers Standard / Frontier / Done and jumps to Settings filtered to that provider', () => {
    const env = plansEnv();
    const submitted = press(opened(env), providers({ text: 'a' }, { text: 'deepseek' }, 'enter', { text: 'sk-deepseek-test-placeholder' }, 'enter')).state;
    const afterEnv = plansEnv({ DEEPSEEK_API_KEY: 'sk-deepseek-test-placeholder' }, {
      ...PLANS,
      accounts: { ...PLANS.accounts, deepseek: { provider: 'deepseek', signIn: { from: 'env', name: 'DEEPSEEK_API_KEY' }, host: null } },
    });
    const done = commandDone(submitted, readWorkspace(afterEnv, INSTALLED), { argv: ['settings', 'key', 'set', 'deepseek', '--stdin'], code: 0, output: 'Saved.' });
    expect(done.focus).toEqual({ at: 'pick-tier', account: 'deepseek', label: 'DeepSeek', choice: 'standard' });

    const toSettings = press(done, ['enter']);
    expect(toSettings.state.tab).toBe('settings');
    expect(toSettings.state.focus).toMatchObject({ at: 'model-picker', row: 'standard', account: 'deepseek' });
    expect(toSettings.effects).toEqual([{ type: 'load-models' }]);

    const loaded = withModels(toSettings.state, {
      status: 'ready',
      options: [
        { value: 'zai:glm-5.4', label: 'glm-5.4', hint: 'Z.AI' },
        { value: 'deepseek:deepseek-chat', label: 'deepseek-chat', hint: 'DeepSeek' },
        { value: 'deepseek:deepseek-reasoner', label: 'deepseek-reasoner', hint: 'DeepSeek' },
      ],
      problems: [],
    });
    const focus = loaded.focus as Extract<typeof loaded.focus, { at: 'model-picker' }>;
    expect(tierOptions(loaded, focus.row, focus.account).map((o) => o.value)).toEqual([
      'deepseek:deepseek-chat',
      'deepseek:deepseek-reasoner',
    ]);
  });

  it('pressing m on a ready account in Providers opens Settings model picker for that provider', () => {
    const openedTier = press(opened(plansEnv()), providers('down', { text: 'm' }, 'right', 'enter'));
    expect(openedTier.state.tab).toBe('settings');
    expect(openedTier.state.focus).toMatchObject({ at: 'model-picker', row: 'frontier', account: 'zai' });
  });
});

it('gives keyboard guidance for reachable focus states without running effects', () => {
  const keys: Press[] = ['up','down','left','right','tab','shift-tab','enter','escape','ctrl-k','backspace',...['?','/','a','m','x'].map(text=>({text}))];
  for (const env of [plansEnv(),tenv()]) {
    const queue = [opened(env)];
    const visited = new Set<string>();
    for(const state of queue) {
      const key = JSON.stringify([state.tab,state.focus.at,'value' in state.focus ? state.focus.value : '', 'purpose' in state.focus ? state.focus.purpose : '', !!state.providerFilter, 'filter' in state.focus && !!state.focus.filter]);
      if(visited.has(key)) continue;
      visited.add(key);
      expect(hintText(state).trim().length,key).toBeGreaterThan(0);
      expect(step(state,{key:'ctrl-c'}).effect).toEqual({type:'exit',code:130});
      for(const input of keys) {
        const next = press(state,[input]);
        if(!next.effects.length) queue.push(next.state);
      }
    }
    expect([...visited].some(key=>key.includes('range'))).toBe(true);
  }
});
