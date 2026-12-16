import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { savePhantomSignIn } from '../../src/agents/phantom-key.mts';
import { localConfigPath, writeLocalConfig } from '../../src/local/config.mts';
import type { Report } from '../../src/local/report.mts';
import { TIER_ROWS, readWorkspace, reportLines, type TierRow } from '../../src/workspace/data.mts';
import { commandDone, hintText, reportRows, reportWidth, resized, resultText, saveArgv, startState, step, tierOptions, withData, withModels, type Effect, type WorkspaceState } from '../../src/workspace/step.mts';
import { cleanDirs, tenv } from '../helpers/env.ts';
import { INSTALLED, PLANS, SAVED_KEYS, opened, plansEnv, press, type Press } from './helpers.ts';

afterEach(cleanDirs);

describe('the workspace reducer: leaving', () => {
  it('Esc from Home leaves with 0, and Esc on another tab goes back to Home first', () => {
    const env = plansEnv();
    expect(press(opened(env), ['escape']).effects).toEqual([{ type: 'exit', code: 0 }]);
    expect(press(opened(env), ['right', 'right', 'escape']).effects).toEqual([]);
    expect(press(opened(env), ['right', 'right', 'escape', 'escape']).effects).toEqual([{ type: 'exit', code: 0 }]);
  });

  it('Ctrl+C leaves with 130 from anywhere, even while a command runs', () => {
    const env = plansEnv();
    expect(press(opened(env), ['right', 'down', 'ctrl-c']).effects).toEqual([{ type: 'exit', code: 130 }]);
    const busy = { ...opened(env), running: ['settings', 'key', 'rm', 'zai'] };
    expect(press(busy, ['escape', 'right', 'enter']).effects).toEqual([]);
    expect(press(busy, ['ctrl-c']).effects).toEqual([{ type: 'exit', code: 130 }]);
  });

  it('below 60 columns or 16 rows no action runs; Esc and Ctrl+C still leave', () => {
    const env = plansEnv();
    for (const size of [{ columns: 59, rows: 40 }, { columns: 120, rows: 15 }]) {
      const small = opened(env, size);
      expect(press(small, ['right', 'right', 'right', 'down', 'enter', { text: 'r' }]).effects).toEqual([]);
      expect(press(small, ['escape']).effects).toEqual([{ type: 'exit', code: 0 }]);
      expect(press(small, ['ctrl-c']).effects).toEqual([{ type: 'exit', code: 130 }]);
    }
  });
});

describe('the workspace reducer: tabs', () => {
  it('←→ walks the tabs in order and wraps around', () => {
    const env = plansEnv();
    const tabs = [];
    let state = opened(env);
    for (let k = 0; k < 5; k++) {
      state = step(state, { key: 'right' }).state;
      tabs.push(state.tab);
    }
    expect(tabs).toEqual(['accounts', 'routing', 'agents', 'usage', 'home']);
    expect(press(opened(env), ['left']).state.tab).toBe('usage');
  });

  it('Home has nothing to move into, so Down keeps the tab bar and Esc still leaves', () => {
    expect(press(opened(plansEnv()), ['down', 'enter', 'escape']).effects).toEqual([{ type: 'exit', code: 0 }]);
  });

  it('r reads the files again from the tab bar and from a row', () => {
    const env = plansEnv();
    expect(press(opened(env), [{ text: 'r' }]).effects).toEqual([{ type: 'reload' }]);
    expect(press(opened(env), ['right', 'right', 'right', 'down', { text: 'r' }]).effects).toEqual([{ type: 'reload' }]);
  });
});

describe('the workspace reducer: Agents', () => {
  it('Enter on an installed agent starts it, and on one that is not installed does nothing', () => {
    const env = plansEnv();
    const agents = ['right', 'right', 'right', 'down'] as const;
    expect(press(opened(env), [...agents, 'enter']).effects).toEqual([{ type: 'start-agent', agent: 'pi' }]);
    expect(press(opened(env), [...agents, 'down', 'enter']).effects).toEqual([]);
    expect(press(opened(env), [...agents, 'down', 'down', 'enter']).effects).toEqual([{ type: 'start-agent', agent: 'claude' }]);
    expect(press(opened(env), [...agents, 'down', 'down', 'down', 'down', 'enter']).effects).toEqual([]);
  });

  it('Enter on an installed agent does nothing before local.json exists', () => {
    const env = tenv({ NO_COLOR: '1' });
    const state = startState(readWorkspace(env, INSTALLED), { columns: 120, rows: 40 });
    expect(press(state, ['right', 'right', 'right', 'down', 'enter']).effects).toEqual([]);
  });

  it('Enter on an agent phantom only found does not start it', () => {
    const env = plansEnv();
    const state = startState(readWorkspace(env, (bin) => INSTALLED(bin) || bin === 'gemini'), { columns: 120, rows: 40 });
    const agents = ['right', 'right', 'right', 'down'] as const;
    expect(state.data.agents.map((agent) => agent.agent)).toEqual(['pi', 'opencode', 'claude', 'codex', 'gemini']);
    expect(press(state, [...agents, 'down', 'down', 'down', 'down', 'down', 'enter']).effects).toEqual([]);
    expect(press(state, [...agents, 'enter']).effects).toEqual([{ type: 'start-agent', agent: 'pi' }]);
  });

  it('←→ on a row switches tabs, and Up from the first row goes back to the tab bar', () => {
    const env = plansEnv();
    expect(press(opened(env), ['right', 'right', 'right', 'down', 'right']).state.tab).toBe('usage');
    expect(press(opened(env), ['right', 'right', 'right', 'down', 'up', 'escape', 'escape']).effects).toEqual([{ type: 'exit', code: 0 }]);
  });
});

describe('the workspace reducer: Usage', () => {
  it('starts on the last day, and Enter on a choice shows that many days', () => {
    const env = plansEnv();
    const usage = ['left', 'down'] as const;
    expect(press(opened(env), [...usage]).state.usageDays).toBe('1');
    expect(press(opened(env), [...usage, 'down', 'enter']).state.usageDays).toBe('7');
    expect(press(opened(env), [...usage, 'down', 'down', 'enter']).state.usageDays).toBe('30');
    expect(press(opened(env), [...usage, 'down', 'down', 'down', 'enter']).state.usageDays).toBe('30');
    expect(press(opened(env), [...usage, 'down', 'up', 'enter']).state.usageDays).toBe('1');
  });

  const busyReport: Report = {
    since: null,
    requests: 90,
    from: '2026-12-06T03:00:00.000Z',
    to: '2026-12-06T16:00:00.000Z',
    tiers: { standard: 36, frontier: 54 },
    models: Array.from({ length: 6 }, (_, k) => ({ account: 'gateway', model: `vendor/model-${k}`, requests: 15, tokens_in: 500_000, tokens_out: 30_000, total_ms_p50: 2200, total_ms_p95: 3600, first_byte_ms_p50: 600 })),
    reasons: ['short', 'long', 'tools'].map((reason) => ({ reason, requests: 30 })),
    conversations: { count: 23, started_on_frontier: 5, moved_up: 4, came_back_down: 1 },
    fallbacks: [],
    failures: [],
  };
  const busy = (size: { columns: number; rows: number }): WorkspaceState => {
    const state = opened(plansEnv(), size);
    return { ...state, data: { ...state.data, usage: { '1': busyReport, '7': busyReport, '30': busyReport } } };
  };
  const onLastChoice = ['left', 'down', 'down', 'down'] as const;
  const lastTop = (size: { columns: number; rows: number }) => reportLines(busyReport, reportWidth(size)).length - reportRows(size);

  it('↓ past the last choice scrolls a report taller than the window one line at a time, and stops at its end', () => {
    const size = { columns: 80, rows: 24 };
    expect(lastTop(size)).toBeGreaterThan(0);
    expect(press(busy(size), [...onLastChoice, 'down']).state.focus).toEqual({ at: 'report', top: 0 });
    expect(press(busy(size), [...onLastChoice, 'down', 'down', 'down']).state.focus).toEqual({ at: 'report', top: 2 });
    const pastTheEnd = Array<Press>(lastTop(size) + 10).fill('down');
    expect(press(busy(size), [...onLastChoice, 'down', ...pastTheEnd]).state.focus).toEqual({ at: 'report', top: lastTop(size) });
    expect(press(busy(size), [...onLastChoice, 'down', 'down', 'up', 'up']).state.focus).toEqual({ at: 'row', value: '30' });
    expect(press(busy(size), [...onLastChoice, 'down', 'escape']).state.focus).toEqual({ at: 'tabs' });
  });

  it('a report that fits leaves ↓ on the last choice', () => {
    expect(press(busy({ columns: 120, rows: 80 }), [...onLastChoice, 'down']).state.focus).toEqual({ at: 'row', value: '30' });
  });

  it('a taller window keeps the end of the report in view, and one the report fits in moves back to the choices', () => {
    const size = { columns: 80, rows: 24 };
    const atEnd = press(busy(size), [...onLastChoice, 'down', ...Array<Press>(lastTop(size)).fill('down')]).state;
    const taller = { columns: 80, rows: 30 };
    expect(resized(atEnd, taller).focus).toEqual({ at: 'report', top: lastTop(taller) });
    expect(resized(atEnd, { columns: 120, rows: 80 }).focus).toEqual({ at: 'row', value: '30' });
  });
});

describe('the workspace reducer: a local.json that does not read', () => {
  it('offers no rows on Providers or Tiers, and does not start an agent', () => {
    const env = plansEnv();
    writeFileSync(localConfigPath(env), '{ not json');
    const state = opened(env);
    expect(state.data.problem).toContain('local.json');
    expect(press(state, ['right', 'down', 'enter', { text: 'x' }, 'enter']).effects).toEqual([]);
    expect(press(state, ['right', 'right', 'down', 'enter', 'enter']).effects).toEqual([]);
    expect(press(state, ['right', 'right', 'right', 'down', 'enter']).effects).toEqual([]);
    expect(readWorkspace(env, INSTALLED).providers).toEqual([]);
  });
});

const providers = (...keys: Press[]): Press[] => ['right', 'down', ...keys];
const signedIn = (state: WorkspaceState): WorkspaceState => ({
  ...state,
  data: { ...state.data, providers: state.data.providers.map((p) => (p.kind === 'openai-chatgpt' ? { ...p, from: 'person@example.com', state: { ready: true, word: 'signed in' } } : p)) },
});

const phantomSignedIn = (state: WorkspaceState): WorkspaceState => ({
  ...state,
  data: { ...state.data, providers: state.data.providers.map((p) => (p.kind === 'phantom' ? { ...p, hasKey: true, from: 'browser sign-in', state: { ready: true, word: 'signed in' } } : p)) },
});

describe('the workspace reducer: Accounts', () => {
  it('Connect takes the key in the box, then runs key set --stdin with the key as input, and keeps no copy', () => {
    const key = 'planted-typed-zai-placeholder';
    const { state, effects } = press(opened(plansEnv()), providers({ text: 'zai' }, 'enter', 'enter', 'enter', { text: key }, 'enter'));
    expect(effects).toEqual([{ type: 'run-with-input', argv: ['settings', 'key', 'set', 'zai', '--stdin'], input: key }]);
    expect(JSON.stringify(state)).not.toContain(key);
    expect(state.running).toEqual(['settings', 'key', 'set', 'zai', '--stdin']);
  });

  it('typing in the filter narrows the rows Enter reaches, and a filter with no match reaches none', () => {
    const env = plansEnv({}, SAVED_KEYS);
    expect(press(opened(env), providers({ text: 'gate' }, 'enter', 'enter', 'right', 'right', 'enter')).effects).toEqual([{ type: 'run', argv: ['settings', 'key', 'rm', 'gateway'] }]);
    expect(press(opened(env), providers({ text: 'nothing-like-this' }, 'enter', 'enter', 'enter')).effects).toEqual([]);
    const widened = providers({ text: 'gatex' }, 'backspace', 'enter', 'enter', 'left', 'enter');
    expect(press(opened(env), widened).effects).toEqual([{ type: 'run', argv: ['settings', 'key', 'rm', 'gateway'] }]);
  });

  it('Use Keychain item asks for the service name and runs key use-keychain', () => {
    const { effects } = press(opened(plansEnv()), providers({ text: 'zai' }, 'enter', 'enter', 'right', 'enter', { text: 'zai-api-key' }, 'enter'));
    expect(effects).toEqual([{ type: 'run', argv: ['settings', 'key', 'use-keychain', 'zai', '--service', 'zai-api-key'] }]);
  });

  it('Esc in the key box runs nothing and forgets what was typed; Enter on an empty box runs nothing', () => {
    const key = 'planted-abandoned-placeholder';
    const { state, effects } = press(opened(plansEnv()), providers({ text: 'zai' }, 'enter', 'enter', 'enter', { text: key }, 'escape', 'enter', 'enter'));
    expect(effects).toEqual([]);
    expect(JSON.stringify(state)).not.toContain(key);
  });

  it('Remove key is offered only to an account with a key phantom can forget, not to one with no key or one read from an environment variable', () => {
    const env = plansEnv({}, { ...PLANS, accounts: { ...PLANS.accounts, zai: { provider: 'zai-coding-plan', signIn: null } } });
    expect(press(opened(env), providers({ text: 'zai' }, 'enter', 'enter', 'right', 'right', 'enter', { text: 'k' }, 'escape', 'escape', 'escape')).effects).toEqual([]);
    expect(press(opened(env), providers({ text: 'gateway' }, 'enter', 'enter', 'left', 'enter', { text: 'k' }, 'escape', 'escape', 'escape')).effects).toEqual([]);
    expect(press(opened(plansEnv({}, SAVED_KEYS)), providers({ text: 'gateway' }, 'enter', 'enter', 'left', 'enter')).effects).toEqual([{ type: 'run', argv: ['settings', 'key', 'rm', 'gateway'] }]);
  });

  it('ChatGPT signs in with the terminal handed back, and signs out with a plain command', () => {
    const env = plansEnv();
    expect(press(opened(env), providers({ text: 'chatgpt' }, 'enter', 'enter', 'enter')).effects).toEqual([{ type: 'hand-back', argv: ['settings', 'chatgpt', 'login'] }]);
    expect(press(signedIn(opened(env)), providers({ text: 'chatgpt' }, 'enter', 'enter', 'enter')).effects).toEqual([{ type: 'run', argv: ['settings', 'chatgpt', 'logout'] }]);
  });

  it('Phantom AI signs in with the terminal handed back to phantom login', () => {
    expect(press(opened(plansEnv()), providers({ text: 'phantom' }, 'enter', 'enter', 'enter')).effects).toEqual([{ type: 'hand-back', argv: ['login'] }]);
  });

  it('a signed-in Phantom AI offers Use free models, which puts both tiers on phantom:free, and Sign out', () => {
    const freeModels = ['settings', '--standard', 'phantom:phantom:free', '--frontier', 'phantom:phantom:free'];
    const env = plansEnv();
    expect(press(phantomSignedIn(opened(env)), providers({ text: 'phantom' }, 'enter', 'enter', 'enter')).effects).toEqual([{ type: 'run', argv: freeModels }]);
    expect(press(phantomSignedIn(opened(env)), providers({ text: 'phantom' }, 'enter', 'enter', 'right', 'enter')).effects).toEqual([{ type: 'run', argv: ['logout'] }]);
  });

  it('Use free models names the account phantom-2 when another account already holds the name phantom', () => {
    const env = plansEnv({}, { ...PLANS, accounts: { ...PLANS.accounts, phantom: { provider: 'vercel', signIn: null } } });
    const { effects } = press(phantomSignedIn(opened(env)), providers({ text: 'phantom-2' }, 'enter', 'enter', 'enter'));
    expect(effects).toEqual([{ type: 'run', argv: expect.arrayContaining(['--standard', 'phantom-2:phantom:free', '--frontier', 'phantom-2:phantom:free']) }]);
  });

  it('Up from the first row reaches the filter, and Esc climbs from the filter to the tab bar, Home and out', () => {
    const env = plansEnv({}, SAVED_KEYS);
    expect(press(opened(env), providers('down', 'up', { text: 'gate' }, 'enter', 'enter', 'right', 'right', 'enter')).effects).toEqual([{ type: 'run', argv: ['settings', 'key', 'rm', 'gateway'] }]);
    expect(press(opened(env), providers('escape', 'escape', 'escape')).effects).toEqual([{ type: 'exit', code: 0 }]);
    expect(press(opened(env), providers('down', 'enter', 'escape', 'escape', 'escape', 'escape')).effects).toEqual([{ type: 'exit', code: 0 }]);
  });

  it('/ on a row moves to the filter', () => {
    expect(press(opened(plansEnv()), providers('down', { text: '/' })).state.focus).toEqual({ at: 'filter' });
  });

  it('r in the filter is a letter, not a reload', () => {
    expect(press(opened(plansEnv()), providers({ text: 'r' })).effects).toEqual([]);
  });

  it('after a command, the result shows until the next key, and a row that went away moves the focus to one that is there', () => {
    const env = plansEnv();
    const { state } = press(opened(env), providers({ text: 'zai' }, 'enter', 'enter', 'right', 'right', 'enter'));
    const after = commandDone(state, readWorkspace(env, INSTALLED), { argv: ['settings', 'key', 'rm', 'zai'], code: 0, output: 'zai has no key now.' });
    expect(after.running).toBeNull();
    expect(after.result?.code).toBe(0);
    expect(step(after, { key: 'down' }).state.result).toBeNull();
    const gone = { ...after.data, providers: after.data.providers.filter((p) => p.name !== 'zai') };
    expect(withData({ ...after, focus: { at: 'action', account: 'zai', action: 'remove' } }, gone).focus).toEqual({ at: 'tabs' });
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

const IMPROVE_AI_MODEL_KEY = 'sk-phantom-planted-improve-ai-model';
const signedInForImproveAiModel = () => plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder', PHANTOM_API_KEY: IMPROVE_AI_MODEL_KEY });
const tiersOpen = (env = signedInForImproveAiModel()) => withModels(press(opened(env), ['right', 'right']).state, MODELS);
const toRow = (row: TierRow): Press[] => ['down', ...Array<Press>(TIER_ROWS.indexOf(row)).fill('down')];
const choose = (row: TierRow, filter: string): Press[] => [...toRow(row), 'enter', { text: filter }, 'enter'];
const pick = (row: TierRow, filter: string): Press[] => [...choose(row, filter), 'escape'];
const toggleImproveAiModel: Press[] = [...toRow('improve-ai-model'), { text: ' ' }];
const toSave: Press[] = ['down', ...Array<Press>(TIER_ROWS.length).fill('down')];
const ran = (effects: Effect[]) => effects.filter((e) => e.type === 'run' || e.type === 'run-with-input' || e.type === 'hand-back');

describe('the workspace reducer: Routing', () => {
  it('picking glm-5.3 for Standard and pressing Save runs one settings command with only that row', () => {
    const { effects } = press(tiersOpen(), [...pick('standard', 'glm-5.3'), ...toSave, 'enter']);
    expect(ran(effects)).toEqual([{ type: 'run', argv: ['settings', '--standard', 'zai:glm-5.3'] }]);
  });

  it('Save and Discard are out of reach until a row differs from local.json, and choosing the saved value again changes nothing', () => {
    expect(ran(press(tiersOpen(), [...toSave, 'enter', 'right', 'enter']).effects)).toEqual([]);
    const back = press(tiersOpen(), [...pick('standard', 'glm-5.3'), ...pick('standard', 'glm-5.4')]);
    expect(ran(back.effects)).toEqual([]);
    expect(saveArgv(back.state)).toEqual(['settings']);
  });

  it('Save sends each changed row once, in the order of the rows', () => {
    const sharingOn = plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder', PHANTOM_API_KEY: IMPROVE_AI_MODEL_KEY }, { ...PLANS, improveAiModel: true });
    const keys = [...toggleImproveAiModel, 'escape', ...pick('sensitivity', 'strict'), ...pick('frontier', 'glm-5.3-flash'), ...toSave, 'enter'] as Press[];
    expect(ran(press(tiersOpen(sharingOn), keys).effects)).toEqual([{ type: 'run', argv: ['settings', '--frontier', 'zai:glm-5.3-flash', '--sensitivity', 'strict', '--improve-ai-model', 'off'] }]);
  });

  it('Discard runs nothing and puts every row back', () => {
    const { state, effects } = press(tiersOpen(), [...pick('standard', 'glm-5.3'), ...toggleImproveAiModel, ...toSave, 'right', 'enter']);
    expect(ran(effects)).toEqual([]);
    expect(saveArgv(state)).toEqual(['settings']);
  });

  it('leaving the tab with changes asks first: Stay keeps them, Leave without saving drops them', () => {
    const changed = pick('sensitivity', 'strict');
    const stayed = press(tiersOpen(), [...changed, 'right', 'enter']).state;
    expect(stayed.tab).toBe('routing');
    expect(saveArgv(stayed)).toEqual(['settings', '--sensitivity', 'strict']);
    expect(press(tiersOpen(), [...changed, 'right', 'escape']).state.tab).toBe('routing');
    const left = press(tiersOpen(), [...changed, 'right', 'left', 'enter']).state;
    expect(left.tab).toBe('agents');
    expect(saveArgv(left)).toEqual(['settings']);
    expect(press(tiersOpen(), [...changed, 'escape', 'left', 'enter']).state.tab).toBe('home');
    expect(press(tiersOpen(), ['right']).state.tab).toBe('agents');
    expect(press(tiersOpen(), ['escape']).state.tab).toBe('home');
  });

  it('turning Improve AI model on shows what it shares and asks once more before it saves; turning it off does not ask', () => {
    const on = [...toggleImproveAiModel, ...toSave, 'enter'] as Press[];
    expect(ran(press(tiersOpen(), on).effects)).toEqual([]);
    expect(ran(press(tiersOpen(), [...on, 'enter']).effects)).toEqual([]);
    expect(ran(press(tiersOpen(), [...on, 'escape']).effects)).toEqual([]);
    expect(ran(press(tiersOpen(), [...on, 'right', 'enter']).effects)).toEqual([{ type: 'run', argv: ['settings', '--improve-ai-model', 'on'] }]);
    const sharingOn = plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder', PHANTOM_API_KEY: IMPROVE_AI_MODEL_KEY }, { ...PLANS, improveAiModel: true });
    expect(ran(press(tiersOpen(sharingOn), [...toggleImproveAiModel, ...toSave, 'enter']).effects)).toEqual([{ type: 'run', argv: ['settings', '--improve-ai-model', 'off'] }]);
  });

  it('does not turn Improve AI model on without a Phantom sign-in, and says why', () => {
    const withoutSignIn = plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder' });
    const off = tiersOpen(withoutSignIn);
    expect(saveArgv(press(off, toggleImproveAiModel).state)).toEqual(['settings']);
    expect(hintText(press(off, toRow('improve-ai-model')).state)).toBe('↑↓ move  sign in to Phantom AI first  ←→ tabs  esc back');
    expect(hintText(press(tiersOpen(), toRow('improve-ai-model')).state)).toBe('↑↓ move  space toggle  ←→ tabs  esc back');
  });

  it('ctrl+s saves the changed rows from a row, an open list or the buttons, and does nothing with no change or on another tab', () => {
    const changed = choose('sensitivity', 'strict');
    const argv = ['settings', '--sensitivity', 'strict'];
    expect(ran(press(tiersOpen(), [...changed, 'ctrl-s']).effects)).toEqual([{ type: 'run', argv }]);
    expect(ran(press(tiersOpen(), [...changed, 'enter', 'ctrl-s']).effects)).toEqual([{ type: 'run', argv }]);
    expect(ran(press(tiersOpen(), [...changed, 'down', 'ctrl-s']).effects)).toEqual([{ type: 'run', argv }]);
    expect(ran(press(tiersOpen(), [...toRow('standard'), 'ctrl-s']).effects)).toEqual([]);
    expect(ran(press(opened(plansEnv()), ['right', 'down', 'down', 'ctrl-s']).effects)).toEqual([]);
  });

  it('ctrl+s with Improve AI model turned on asks once more, as Save does', () => {
    const { state, effects } = press(tiersOpen(), [...toggleImproveAiModel, 'ctrl-s']);
    expect(ran(effects)).toEqual([]);
    expect(state.focus).toEqual({ at: 'confirm', ask: { improveAiModel: true }, yes: false });
  });

  it('names ctrl+s in the key line only while a change is not saved', () => {
    expect(hintText(press(tiersOpen(), toRow('standard')).state)).toBe('↑↓ move  ↵ change  ←→ tabs  esc back');
    expect(hintText(press(tiersOpen(), choose('sensitivity', 'strict')).state)).toBe('↑↓ move  ↵ change  ctrl+s save  esc back');
  });

  it("takes a typed account:model when a provider's list could not be read, but only on a connected account", () => {
    const state = withModels(tiersOpen(), { status: 'ready', options: [], problems: ["Could not load Vercel AI Gateway's models."] });
    expect(ran(press(state, [...pick('frontier', 'gateway:anthropic/claude-opus-5.5'), ...toSave, 'enter']).effects)).toEqual([{ type: 'run', argv: ['settings', '--frontier', 'gateway:anthropic/claude-opus-5.5'] }]);
    expect(ran(press(state, [...pick('frontier', 'nowhere:some-model'), ...toSave, 'enter']).effects)).toEqual([]);
  });

  it('asks for the models the first time a model list opens, and again after a command', () => {
    const env = plansEnv();
    const first = press(press(opened(env), ['right', 'right']).state, [...toRow('standard'), 'enter']);
    expect(first.effects).toEqual([{ type: 'load-models' }]);
    expect(press(first.state, ['escape', 'enter']).effects).toEqual([]);
    expect(press(first.state, ['escape', 'down', 'down', 'down', 'down', 'enter']).effects).toEqual([]);
    const after = commandDone(first.state, readWorkspace(env, INSTALLED), { argv: ['settings', 'key', 'rm', 'zai'], code: 0, output: '' });
    expect(press({ ...after, focus: { at: 'row', value: 'frontier' } }, ['enter']).effects).toEqual([{ type: 'load-models' }]);
  });

  it('before any tiers are saved, shows both as unchosen and saves them as a pair', () => {
    const fresh = withModels(press(opened(tenv({ NO_COLOR: '1', ZAI_API_KEY: 'planted-zai-placeholder' })), ['right', 'right']).state, MODELS);
    expect(fresh.data.saved).toMatchObject({ standard: '', frontier: '' });
    expect(saveArgv(press(fresh, choose('sensitivity', 'strict')).state)).toEqual(['settings', '--sensitivity', 'strict']);
    const both = press(fresh, [...choose('frontier', 'glm-5.4'), 'up', 'enter', { text: 'glm-5.3' }, 'enter']).state;
    expect(saveArgv(both)).toEqual(['settings', '--standard', 'zai:glm-5.3', '--frontier', 'zai:glm-5.4']);
  });

  it('↑↓ walk the open list, Backspace widens the filter, and Esc closes it without a change', () => {
    expect(saveArgv(press(tiersOpen(), [...toRow('standard'), 'enter', 'down', 'down', 'escape']).state)).toEqual(['settings']);
    expect(saveArgv(press(tiersOpen(), [...toRow('standard'), 'enter', 'down', 'enter']).state)).toEqual(['settings', '--standard', 'zai:glm-5.3']);
    expect(saveArgv(press(tiersOpen(), [...toRow('standard'), 'enter', { text: 'glm-5.3-flashx' }, 'backspace', 'enter']).state)).toEqual(['settings', '--standard', 'zai:glm-5.3-flash']);
    expect(saveArgv(press(tiersOpen(), [...toRow('standard'), 'enter', { text: 'zzz' }, 'down', 'up', 'enter']).state)).toEqual(['settings']);
  });

  it('after Save works, the rows match local.json again, and the focus leaves the buttons', () => {
    const env = plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder' });
    const saving = press(tiersOpen(env), [...pick('sensitivity', 'strict'), ...toSave, 'enter']).state;
    writeLocalConfig(env, { ...PLANS, sensitivity: 'strict' });
    const saved = commandDone(saving, readWorkspace(env, INSTALLED), { argv: ['settings', '--sensitivity', 'strict'], code: 0, output: '' });
    expect(saveArgv(saved)).toEqual(['settings']);
    expect(saved.focus).toEqual({ at: 'row', value: TIER_ROWS.at(-1) });
  });
});

const PHANTOM_MODELS = {
  status: 'ready' as const,
  options: [
    { value: 'phantom:phantom', label: 'phantom', hint: 'Phantom AI · picks a model for each task', phantomAi: { zdr: false, free: false } },
    { value: 'phantom:phantom:free', label: 'phantom:free', hint: 'Phantom AI · free models only', phantomAi: { zdr: false, free: true } },
    { value: 'phantom:phantom:private', label: 'phantom:zdr', hint: 'Phantom AI · ZDR models only', phantomAi: { zdr: true, free: false } },
    { value: 'phantom:meta/muse-ember-1.1', label: 'meta/muse-ember-1.1', hint: 'Phantom AI · ZDR', phantomAi: { zdr: true, free: false } },
    { value: 'phantom:quiverai/arrow-2.5', label: 'quiverai/arrow-2.5', hint: 'Phantom AI · free', phantomAi: { zdr: false, free: true } },
    { value: 'zai:glm-5.4', label: 'glm-5.4', hint: 'Z.ai' },
  ],
  problems: [],
};

const phantomOpen = (models: typeof PHANTOM_MODELS | typeof MODELS = PHANTOM_MODELS) => {
  const env = plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder' });
  savePhantomSignIn(env, 'sk-phantom-planted-sign-in', env.PHANTOM_BASE_URL);
  return withModels(press(opened(env), ['right', 'right']).state, models);
};
const scopeOf = (state: WorkspaceState) => (state.focus.at === 'dropdown' ? state.focus.scope : null);
const highlighted = (state: WorkspaceState) => (state.focus.at === 'dropdown' ? state.focus.option : null);
const labelsAt = (state: WorkspaceState, filter = '') => (state.focus.at === 'dropdown' ? tierOptions(state, state.focus.row, filter, state.focus.scope).map((o) => o.label) : []);

describe('the workspace reducer: Phantom AI scopes', () => {
  const standardOpen = () => press(phantomOpen(), [...toRow('standard'), 'enter']).state;

  it('opens a model list on phantom with every option, and → and ← walk phantom, phantom:free and phantom:zdr, wrapping around', () => {
    const open = standardOpen();
    expect(scopeOf(open)).toBe('phantom');
    expect(labelsAt(open)).toEqual(['phantom', 'phantom:free', 'phantom:zdr', 'meta/muse-ember-1.1', 'quiverai/arrow-2.5', 'glm-5.4']);
    const free = press(open, ['right']).state;
    expect([scopeOf(free), labelsAt(free)]).toEqual(['phantom:free', [expect.stringMatching(/^phantom:free$/), 'quiverai/arrow-2.5']]);
    const zdr = press(open, ['right', 'right']).state;
    expect([scopeOf(zdr), labelsAt(zdr)]).toEqual(['phantom:zdr', ['phantom:zdr', 'meta/muse-ember-1.1']]);
    expect(scopeOf(press(open, ['right', 'right', 'right']).state)).toBe('phantom');
    expect(scopeOf(press(open, ['left']).state)).toBe('phantom:zdr');
  });

  it('keeps the highlighted option when the new scope lists it, and highlights the first one when it does not', () => {
    const open = press(standardOpen(), ['up', 'up', 'up', 'up', 'up', 'down']);
    expect(highlighted(open.state)).toBe('phantom:phantom:free');
    expect(highlighted(press(open.state, ['right']).state)).toBe('phantom:phantom:free');
    expect(highlighted(press(open.state, ['right', 'right']).state)).toBe('phantom:phantom:private');
    expect(highlighted(press(open.state, ['right', 'right', 'right']).state)).toBe('phantom:phantom:private');
  });

  it('what is typed narrows the scope it is in, so phantom:zdr with "muse" shows only the ZDR muse models', () => {
    const typedInZdr = press(standardOpen(), ['right', 'right', { text: 'muse' }]).state;
    expect(labelsAt(typedInZdr, 'muse')).toEqual(['meta/muse-ember-1.1']);
    expect(highlighted(typedInZdr)).toBe('phantom:meta/muse-ember-1.1');
    expect(labelsAt(press(standardOpen(), ['right', { text: 'muse' }]).state, 'muse')).toEqual([]);
  });

  it('choosing in phantom:zdr puts the router phantom:private on the row, and Save sends it as account:model', () => {
    const chosen = press(phantomOpen(), [...toRow('standard'), 'enter', 'right', 'right', 'enter']).state;
    expect(saveArgv(chosen)).toEqual(['settings', '--standard', 'phantom:phantom:private']);
  });

  it('typing a router name finds its row, whatever the scope was, and Enter chooses it', () => {
    expect(saveArgv(press(phantomOpen(), pick('frontier', 'phantom:zdr')).state)).toEqual(['settings', '--frontier', 'phantom:phantom:private']);
    expect(saveArgv(press(phantomOpen(), pick('frontier', 'phantom:free')).state)).toEqual(['settings', '--frontier', 'phantom:phantom:free']);
  });

  it('with no list to pick from, a typed phantom name is stored as the router id, and a name Phantom AI does not have is not taken', () => {
    const unread = phantomOpen({ status: 'ready', options: [], problems: ["Could not load Phantom AI's models."] } as unknown as typeof PHANTOM_MODELS);
    expect(saveArgv(press(unread, pick('standard', 'phantom:zdr')).state)).toEqual(['settings', '--standard', 'phantom:phantom:private']);
    expect(saveArgv(press(unread, pick('standard', 'phantom')).state)).toEqual(['settings', '--standard', 'phantom:phantom']);
    expect(saveArgv(press(unread, pick('standard', 'phantom:nope')).state)).toEqual(['settings']);
    expect(saveArgv(press(unread, pick('standard', 'zai:')).state)).toEqual(['settings']);
  });

  it('← and → do nothing in a list with no Phantom AI model, or in a row that is not a model, and the key line names them only when they work', () => {
    const plain = press(tiersOpen(), [...toRow('standard'), 'enter', 'right']).state;
    expect(scopeOf(plain)).toBe('phantom');
    expect(hintText(plain)).toBe('type to filter  ↑↓ move  ↵ choose  esc close');
    const sensitivity = press(phantomOpen(), [...toRow('sensitivity'), 'enter', 'right']).state;
    expect(scopeOf(sensitivity)).toBe('phantom');
    expect(hintText(sensitivity)).toBe('type to filter  ↑↓ move  ↵ choose  esc close');
    expect(hintText(standardOpen())).toBe('type to filter  ←→ scope  ↑↓ move  ↵ choose  esc close');
  });

  it('before any tier is saved, the list has no blank "set now" row ahead of the models', () => {
    const env = tenv({ NO_COLOR: '1', ZAI_API_KEY: 'planted-zai-placeholder' });
    const fresh = withModels(press(opened(env), ['right', 'right']).state, MODELS);
    expect(tierOptions(fresh, 'standard').map((o) => o.value)).toEqual(MODELS.options.map((o) => o.value));
    const set = withModels(press(tiersOpen(), ['right', 'right']).state, { ...MODELS, options: MODELS.options.slice(1) });
    expect(tierOptions(set, 'standard')[0]).toMatchObject({ value: 'zai:glm-5.4', hint: 'set now' });
  });
});

describe('the result box headline', () => {
  const result = (code: number, output: string) => ({ argv: ['settings', 'key', 'set', 'zai', '--stdin'], code, output });

  it('after a Save, names the rows it saved, with what the command said under it', () => {
    const saved = { argv: ['settings', '--frontier', 'zai:glm-5.3', '--sensitivity', 'strict', '--improve-ai-model', 'on'], code: 0, output: 'Wrote local.json.\nFrontier: glm-5.3 on zai\n\nImprove AI model on from now.\n' };
    expect(resultText(saved)).toEqual({ headline: 'Saved Frontier, Sensitivity and Improve AI model.', details: ['Improve AI model on from now.', '', 'Wrote local.json.', 'Frontier: glm-5.3 on zai'] });
    expect(resultText({ ...saved, argv: ['settings', '--improve-ai-model', 'on'] }).headline).toBe('Saved Improve AI model.');
  });

  it('after a Save that failed, says what went wrong instead', () => {
    expect(resultText({ argv: ['settings', '--standard', 'zai:x'], code: 1, output: 'phantom: zai has no model "x".\n' }).headline).toBe('phantom: zai has no model "x".');
  });

  it('after a success, is the first line of what the command printed last, with the rest of that part first under it', () => {
    const { headline, details } = resultText(result(0, 'Wrote local.json.\nStandard: a on zai\n\nImprove AI model on from now.\nEach request is shared.\n'));
    expect(headline).toBe('Improve AI model on from now.');
    expect(details).toEqual(['Each request is shared.', '', 'Wrote local.json.', 'Standard: a on zai']);
  });

  it('after a one-line answer, is that line with nothing under it', () => {
    expect(resultText(result(0, 'Saved the key for zai.\n'))).toEqual({ headline: 'Saved the key for zai.', details: [] });
  });

  it('after a failure, is the first thing the command printed, which says what went wrong', () => {
    const { headline } = resultText(result(1, 'phantom: zai has no model "x".\n\nphantom settings models zai lists them.\n'));
    expect(headline).toBe('phantom: zai has no model "x".');
  });

  it('says done, or names the exit code, when the command printed nothing', () => {
    expect(resultText(result(0, ''))).toEqual({ headline: 'Done.', details: [] });
    expect(resultText(result(2, '\n'))).toEqual({ headline: 'Stopped with exit code 2.', details: [] });
  });

  it('keeps at most eight lines under the headline', () => {
    const output = ['Headline.', ...Array.from({ length: 20 }, (_, k) => `line ${k}`)].join('\n');
    expect(resultText(result(0, output)).details).toHaveLength(8);
  });
});
