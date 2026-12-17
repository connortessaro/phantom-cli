import { describe, it, expect, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import type { RunCommand } from '../../src/core/helpers.mts';
import { writeLocalConfig } from '../../src/local/config.mts';
import type { Effect, KeyPress, NamedKey } from '../../src/workspace/step.mts';
import { readSetup, setupCommandDone, setupHints, setupOutcome, setupStep, setupWithModels, startSetup, type SetupState } from '../../src/workspace/setup-step.mts';
import { Setup } from '../../src/workspace/setup.tsx';
import type { WorkspaceEnd } from '../../src/workspace/workspace.tsx';
import { cleanDirs, tenv, type Env } from '../helpers/env.ts';
import { INSTALLED, PLANS } from './helpers.ts';

afterEach(cleanDirs);

const SIZE = { columns: 100, rows: 30 };
const MODELS = {
  status: 'ready' as const,
  options: [
    { value: 'anthropic:claude-haiku-5-5', label: 'claude-haiku-5-5', hint: 'Anthropic' },
    { value: 'anthropic:claude-sonnet-5-5', label: 'claude-sonnet-5-5', hint: 'Anthropic' },
  ],
  problems: [],
};

const firstRun = (extra: Env = {}) => tenv({ NO_COLOR: '1', ANTHROPIC_API_KEY: 'planted-anthropic-placeholder', ...extra });
const opened = (env: Env, size = SIZE) => startSetup(readSetup(env, INSTALLED), size);

type Press = NamedKey | { text: string };

function press(state: SetupState, keys: Press[]): { state: SetupState; effects: Effect[] } {
  const effects: Effect[] = [];
  for (const key of keys) {
    const next = setupStep(state, typeof key === 'string' ? ({ key } as KeyPress) : key);
    state = next.state;
    if (next.effect.type !== 'none') effects.push(next.effect);
  }
  return { state, effects };
}

const onTiers = (env = firstRun(), models = MODELS) => setupWithModels(press(opened(env), ['tab']).state, models);

describe('the setup wizard: Accounts', () => {
  it('lists what is found with where its key comes from, and offers ChatGPT and the key accounts to add', () => {
    const data = readSetup(firstRun(), INSTALLED);
    expect(data.found).toEqual([{ name: 'anthropic', label: 'Anthropic', detail: '✓ key from ANTHROPIC_API_KEY' }]);
    expect(data.offered.map((o) => o.name)).toEqual(['chatgpt', 'zai', 'zai-api', 'gateway', 'openrouter', 'openai', 'deepseek']);
    expect(data.offered[0]).toMatchObject({ label: 'ChatGPT plan', signIn: true });
  });

  it('Enter on a key account runs key set --stdin with the typed key as input, and keeps no copy', () => {
    const key = 'planted-typed-zai-placeholder';
    const { state, effects } = press(opened(firstRun()), ['down', { text: key }, 'enter']);
    expect(effects).toEqual([{ type: 'run-with-input', argv: ['settings', 'key', 'set', 'zai', '--stdin'], input: key }]);
    expect(JSON.stringify(state)).not.toContain(key);
  });

  it('Enter with nothing typed asks for the key, Esc clears what was typed, and moving forgets it', () => {
    const empty = press(opened(firstRun()), ['down', 'enter']);
    expect(empty.effects).toEqual([]);
    expect(setupOutcome(empty.state)?.text).toBe('Paste or type the Z.AI Coding Plan key first.');
    const cleared = press(opened(firstRun()), ['down', { text: 'planted' }, 'escape']);
    expect(cleared.effects).toEqual([]);
    expect(cleared.state.focus).toEqual({ at: 'offered', name: 'zai', typed: '' });
    expect(press(opened(firstRun()), ['down', { text: 'planted' }, 'down']).state.focus).toEqual({ at: 'offered', name: 'zai-api', typed: '' });
  });

  it('Enter on ChatGPT hands the terminal to its browser sign-in', () => {
    expect(press(opened(firstRun()), ['enter']).effects).toEqual([{ type: 'hand-back', argv: ['settings', 'chatgpt', 'login'] }]);
  });

  it('after a key is saved, its row moves to found and the focus moves to the next account', () => {
    const env = firstRun({ ZHIPU_API_KEY: 'planted-zhipu-placeholder' });
    const before = press(opened(firstRun()), ['down', { text: 'planted-key' }, 'enter']).state;
    const after = setupCommandDone(before, readSetup(env, INSTALLED), { argv: ['settings', 'key', 'set', 'zai', '--stdin'], code: 0, output: 'Saved the key for zai in a file only you can read.' });
    expect(after.data.found.map((f) => f.name)).toContain('zai');
    expect(after.focus).toEqual({ at: 'offered', name: 'zai-api', typed: '' });
    expect(setupOutcome(after)?.text).toBe('✓ Saved the key for zai in a file only you can read.');
  });

  it('Esc with nothing typed leaves with 0, and Ctrl+C stops with 130', () => {
    expect(press(opened(firstRun()), ['escape']).effects).toEqual([{ type: 'exit', code: 0 }]);
    expect(press(opened(firstRun()), ['down', { text: 'x' }, 'ctrl-c']).effects).toEqual([{ type: 'exit', code: 130 }]);
  });
});

describe('the setup wizard: Tiers', () => {
  it('Tab goes from Accounts straight to Tiers, and Shift+Tab goes back', () => {
    const tiers = press(opened(firstRun()), ['tab']).state;
    expect([tiers.step, tiers.focus]).toEqual(['tiers', { at: 'tier', tier: 'standard' }]);
    expect(press(tiers, ['shift-tab']).state.step).toBe('accounts');
  });

  it('asks for the models when a list first opens, and highlights the first one', () => {
    const first = press(press(opened(firstRun()), ['tab']).state, ['enter']);
    expect(first.effects).toEqual([{ type: 'load-models' }]);
    expect(setupWithModels(first.state, MODELS).focus).toEqual({ at: 'dropdown', tier: 'standard', option: 'anthropic:claude-haiku-5-5', filter: '' });
  });

  it('← browses the providers, so Tab saves a model from each of two accounts', () => {
    const env = firstRun({ ZAI_API_KEY: 'planted-zai-placeholder' });
    const models = { ...MODELS, options: [MODELS.options[0], { value: 'zai:glm-5.4', label: 'glm-5.4', hint: 'Z.AI Coding Plan' }] };
    const keys: Press[] = ['enter', 'enter', 'down', 'enter', 'left', 'down', 'right', 'enter', 'tab'];
    expect(press(onTiers(env, models), keys).effects).toEqual([{ type: 'run', argv: ['settings', '--standard', 'anthropic:claude-haiku-5-5', '--frontier', 'zai:glm-5.4'] }]);
  });

  it('Tab with a tier not chosen saves nothing and says which, then saves both tiers once chosen', () => {
    const none = press(onTiers(), ['tab']);
    expect(none.effects).toEqual([]);
    expect(setupOutcome(none.state)?.text).toBe('Choose a model for Standard and Frontier first.');
    const both = press(onTiers(), ['enter', 'enter', 'down', 'enter', { text: 'sonnet' }, 'enter', 'tab']);
    expect(both.effects).toEqual([{ type: 'run', argv: ['settings', '--standard', 'anthropic:claude-haiku-5-5', '--frontier', 'anthropic:claude-sonnet-5-5'] }]);
  });

  it('starts from the saved tiers when their account is connected', () => {
    const env = firstRun({ ZAI_API_KEY: 'planted-zai-placeholder' });
    writeLocalConfig(env, PLANS);
    expect(opened(env).picks).toEqual({ standard: 'zai:glm-5.4', frontier: null });
  });

  it('Esc with tier choices not saved asks first; Stay keeps them and Leave leaves with 0', () => {
    const chosen = press(onTiers(), ['enter', 'enter']).state;
    const asked = press(chosen, ['escape']);
    expect(asked.effects).toEqual([]);
    expect(asked.state.focus).toMatchObject({ at: 'leave', yes: false });
    expect(press(asked.state, ['enter']).state.picks.standard).toBe('anthropic:claude-haiku-5-5');
    expect(press(asked.state, ['right', 'enter']).effects).toEqual([{ type: 'exit', code: 0 }]);
    expect(press(onTiers(), ['escape']).effects).toEqual([{ type: 'exit', code: 0 }]);
  });

  it('a saved routing moves on to Done, offering the agents phantom starts, then Later', () => {
    const env = firstRun();
    const saving = press(onTiers(env), ['enter', 'enter', 'down', 'enter', 'down', 'enter', 'tab']).state;
    writeLocalConfig(env, { ...PLANS, accounts: { anthropic: { provider: 'anthropic', signIn: { from: 'env', name: 'ANTHROPIC_API_KEY' }, host: null } }, tiers: { standard: { account: 'anthropic', model: 'claude-haiku-5-5' }, frontier: { account: 'anthropic', model: 'claude-sonnet-5-5' } } });
    const done = setupCommandDone(saving, readSetup(env, INSTALLED), { argv: ['settings', '--standard', 'anthropic:claude-haiku-5-5', '--frontier', 'anthropic:claude-sonnet-5-5'], code: 0, output: '' });
    expect(done.step).toBe('done');
    expect(done.focus).toEqual({ at: 'agent', value: 'pi' });
    expect(press(done, ['enter']).effects).toEqual([{ type: 'start-agent', agent: 'pi' }]);
    expect(press(done, [{ text: '2' }]).effects).toEqual([{ type: 'start-agent', agent: 'claude' }]);
    expect(press(done, [{ text: 'l' }]).effects).toEqual([{ type: 'exit', code: 0 }]);
    expect(press(done, ['down', 'down', 'enter']).effects).toEqual([{ type: 'exit', code: 0 }]);
    expect(setupHints(done)).toBe('↑↓ move  ↵ start  esc done');
  });

  it('a routing save that fails stays on Tiers with what the command said', () => {
    const saving = press(onTiers(), ['enter', 'enter', 'down', 'enter', 'down', 'enter', 'tab']).state;
    const failed = setupCommandDone(saving, saving.data, { argv: saving.running!, code: 1, output: 'anthropic has no model "x".' });
    expect(failed.step).toBe('tiers');
    expect(setupOutcome(failed)).toEqual({ good: false, text: '✗ anthropic has no model "x".' });
  });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const KEYS = { up: '\u001B[A', down: '\u001B[B', enter: '\r', tab: '\t', escape: '\u001B' } as const;

function openApp(env: Env, columns = 100) {
  const ran: { argv: string[]; input?: string }[] = [];
  const ends: WorkspaceEnd[] = [];
  const runCommand: RunCommand = async (argv, options = {}) => {
    ran.push(options.input === undefined ? { argv } : { argv, input: options.input });
    return 0;
  };
  const app = render(<Setup env={env} runCommand={runCommand} installed={INSTALLED} onEnd={(end) => ends.push(end)} />);
  Object.defineProperty(app.stdout, 'columns', { value: columns });
  Object.defineProperty(app.stdout, 'rows', { value: 30 });
  const type = async (...keys: (keyof typeof KEYS | { text: string })[]) => {
    await settle();
    for (const key of keys) {
      app.stdin.write(typeof key === 'string' ? KEYS[key] : key.text);
      await settle();
    }
  };
  return { ran, ends, type, app };
}

describe('the setup wizard app', () => {
  it('draws step 1 with the steps, both lists and the Keychain line, and never draws a typed key', async () => {
    const key = 'planted-drawn-zai-placeholder';
    const w = openApp(firstRun());
    await w.type('down', { text: key });
    const frame = w.app.lastFrame() ?? '';
    expect(frame).toMatch(/Set up phantom +1 Accounts +2 Tiers/);
    expect(frame).toContain('Which accounts should your agents use?');
    expect(frame).toMatch(/FOUND ON THIS COMPUTER ─+\n +Anthropic +✓ key from ANTHROPIC_API_KEY/);
    expect(frame).toMatch(/ADD ANOTHER ─+\n +ChatGPT plan +sign in with ChatGPT in your browser\n +▸ Z\.AI Coding Plan +Z\.AI Coding Plan key +•+▎/);
    expect(frame).toMatch(/Keys go to (the macOS Keychain|a file only you can read) when you press ↵\. Models are chosen in step 2\./);
    expect(frame).toContain('↵ save key   esc cancel   ↑↓ move   tab next step');
    await w.type('enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'key', 'set', 'zai', '--stdin'], input: key }]);
    expect(w.app.frames.join('')).not.toContain(key);
  });

  it('draws Tiers with their hints after Tab', async () => {
    const w = openApp(firstRun());
    await w.type('tab');
    const tiers = w.app.lastFrame() ?? '';
    expect(tiers).toMatch(/✓ Accounts +2 Tiers/);
    expect(tiers).not.toContain('Phantom AI');
    expect(tiers).toContain('Standard  most steps. Pick something cheap and fast.');
    expect(tiers).toContain('Frontier  hard steps and retries. Pick your strongest model.');
    expect(tiers).toContain('↑↓ move   ↵ choose   shift+tab back   tab save routing');
  });

  it('asks for a bigger window below 60 columns, and Esc leaves', async () => {
    const w = openApp(firstRun(), 59);
    w.app.stdout.emit('resize');
    await w.type();
    expect((w.app.lastFrame() ?? '').replace(/\s+/g, ' ')).toContain('Make the window at least 60 columns by 16 rows to set up phantom (esc leaves).');
    await w.type('escape');
    expect(w.ends).toEqual([{ type: 'exit', code: 0 }]);
  });
});
