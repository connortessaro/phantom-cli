import { describe, it, expect, afterEach, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { stripVTControlCharacters } from 'node:util';
import { run } from '../../src/cli/run.mts';
import type { RunCommand } from '../../src/core/helpers.mts';
import { writeSecret } from '../../src/core/secrets.mts';
import { SENSITIVITIES, isPlanAccount, readLocalConfig, writeLocalConfig } from '../../src/local/config.mts';
import { resolveKey, savedKeyPath } from '../../src/local/keys.mts';
import { requestLog, requestLogPaths } from '../../src/local/request-log.mts';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { wordmark } from '../../src/core/brand.mts';
import { trackSession } from '../../src/bridge/live.mts';
import { requestRecord } from '../helpers/request-record.ts';
import { rememberAgentRun } from '../../src/agents/last-run.mts';
import { saveCredentials } from '../../src/chatgpt/session.mts';
import { SENSITIVITY_HELP } from '../../src/workspace/routing.tsx';
import { tooSmall } from '../../src/workspace/layout.mts';
import { Workspace, tooSmallText, type WorkspaceEnd } from '../../src/workspace/workspace.tsx';
import { cleanDirs, cli, tenv, type Env } from '../helpers/env.ts';
import { ZAI_PLAN, modelsDevCatalog, saveCatalog } from '../helpers/catalog.ts';
import { GATEWAY_LIST } from '../helpers/gateway-models.ts';
import { INSTALLED, PLANS, SAVED_KEYS, plansEnv } from './helpers.ts';

const KEYS = {
  up: '\u001B[A',
  down: '\u001B[B',
  right: '\u001B[C',
  left: '\u001B[D',
  tab: '\t',
  'shift-tab': '\u001B[Z',
  enter: '\r',
  escape: '\u001B',
  backspace: '\u007F',
  'ctrl-c': '\u0003',
  'ctrl-k': '\u000B',
} as const;
type Typed = keyof typeof KEYS | { text: string };

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

type Ran = { argv: string[]; input?: string };

function openApp(env: Env, answer: (...args: Parameters<RunCommand>) => number | Promise<number> = () => 0, installed: (bin: string) => boolean = INSTALLED, initialAgent?: 'codex' | 'claude') {
  const ran: Ran[] = [];
  const ends: WorkspaceEnd[] = [];
  const runCommand: RunCommand = async (argv, options = {}) => {
    ran.push(options.input === undefined ? { argv } : { argv, input: options.input });
    return answer(argv, options);
  };
  const app = render(<Workspace env={env} initialAgent={initialAgent} runCommand={runCommand} installed={installed} onEnd={(end) => ends.push(end)} />);
  const type = async (...keys: Typed[]) => {
    await settle();
    for (const key of keys) {
      app.stdin.write(typeof key === 'string' ? KEYS[key] : key.text);
      await settle();
    }
  };
  const frame = () => app.lastFrame() ?? '';
  const resize = async (columns: number, rows: number) => {
    await vi.waitFor(() => expect(app.stdout.listenerCount('resize')).toBeGreaterThan(0));
    Object.defineProperty(app.stdout, 'columns', { value: columns, configurable: true });
    Object.defineProperty(app.stdout, 'rows', { value: rows, configurable: true });
    app.stdout.emit('resize');
    await vi.waitFor(() => {
      const rendered = stripVTControlCharacters(frame());
      if (tooSmall({ columns, rows })) {
        expect(rendered.replace(/\s+/g, ' ')).toContain(tooSmallText('to use phantom'));
      } else {
        const lines = rendered.split('\n');
        expect(lines).toHaveLength(rows);
        expect(lines[1].trim()).toBe('─'.repeat(columns - 4));
      }
    });
  };
  const waitUntilScreenShows = (text: string) => vi.waitFor(() => expect(frame()).toContain(text));
  return { ran, ends, type, resize, app, frame, waitUntilScreenShows };
}

afterEach(cleanDirs);
afterEach(() => vi.unstubAllGlobals());

describe('the unified TUI app: Agent, Help, and Navigation', () => {
  it('shows the Home models shortcut and keeps the selected row visible at minimum size', async () => {
    const w = openApp(plansEnv());
    await w.resize(60, 16);
    expect(w.frame()).toContain('m models');
    await w.type({ text: 'm' });
    expect(w.frame()).toMatch(/▸ Standard .*Change ↵/);
    await w.type('down', 'enter');
    expect(w.frame()).toContain('FRONTIER MODEL');
    await w.type('escape');
    expect(w.frame()).toMatch(/▸ Frontier .*needs a key.*Change ↵/);
    expect(w.ends).toEqual([]);
    expect(w.ran).toEqual([]);
  });

  it('Esc returns to Agent without quitting, and q quits cleanly', async () => {
    const w = openApp(plansEnv());
    await w.type('shift-tab', 'escape');
    expect(w.ends).toEqual([]);
    await w.type('escape');
    expect(w.ends).toEqual([]);
    expect(w.ran).toEqual([]);
    await w.type({ text: 'q' });
    expect(w.ends).toEqual([{ type: 'exit', code: 0 }]);
  });

  it('? opens Help overlay and Esc closes back to current tab', async () => {
    const w = openApp(plansEnv());
    await w.type('tab', 'tab', { text: '?' });
    expect(w.app.lastFrame() ?? '').toContain('KEYBOARD SHORTCUTS');
    await w.type('escape');
    expect(w.app.lastFrame() ?? '').toContain('PROVIDERS');
    expect(w.ends).toEqual([]);
  });

  it('Ctrl+C leaves with 130', async () => {
    const w = openApp(plansEnv());
    await w.type('tab', 'tab', 'down', 'ctrl-c');
    expect(w.ends).toEqual([{ type: 'exit', code: 130 }]);
  });

  it('with no local.json, Agent shows setup CTA that jumps into Providers on Enter', async () => {
    const w = openApp(tenv({ NO_COLOR: '1' }));
    await w.type();
    const home = w.app.lastFrame() ?? '';
    expect(home).toContain('Connect a provider to get started.');
    expect(home).toContain('Open Providers');
    expect(home).toContain('Setup needed');
    expect(home).not.toContain('Routing on');
    await w.type('enter');
    expect(w.ends).toEqual([]);
    expect(w.app.lastFrame() ?? '').toContain('ADD A MODEL PROVIDER');
  });

});

describe('the Agent tab folder connection', () => {
  it('offers setup from the credentials PHANTOM finds without showing their values', async () => {
    const key = 'fake-provider-placeholder-secret';
    const w = openApp(tenv({ OPENAI_API_KEY: key, NO_COLOR: '1' }), undefined, (bin) => bin === 'codex');
    await w.type();
    expect(w.frame()).toContain('Codex');
    expect(w.frame()).toContain('RECOMMENDED');
    expect(w.frame()).toContain('gpt-5.4-mini');
    expect(w.frame()).not.toContain('OVERVIEW');
    expect(w.frame()).not.toContain('LIVE SESSIONS');
    expect(w.frame()).not.toContain(key);
    await w.type('enter');
    expect(w.frame()).toContain('Approve & start');
    expect(w.frame()).toContain('All agents');
    expect(w.ran).toEqual([]);
  });

  it('requires an explicit choice before handing billing back to the agent', async () => {
    const w = openApp(plansEnv(), undefined, (bin) => bin === 'codex');
    await w.type({ text: 'd' }, 'right', 'left', 'enter');
    expect(w.ends).toEqual([]);
    await w.type({ text: 'd' }, 'right', 'enter');
    expect(w.ends).toEqual([{ type: 'agent', agent: 'codex', direct: true }]);
  });

  it('opens an explicit launch on its review, with a way to customize or cancel', async () => {
    const env = tenv({ OPENAI_API_KEY: 'synthetic' });
    const w = openApp(env, undefined, (bin) => bin === 'codex', 'codex');
    await w.resize(60, 16);
    expect(w.frame()).toContain('Start Codex');
    expect(w.frame()).toContain('Approve & start');
    await w.type({ text: 'm' });
    expect(w.frame()).toContain('STANDARD');
    expect(w.ends).toEqual([]);
    const missing = openApp(tenv(), undefined, INSTALLED, 'claude');
    await missing.type();
    expect(missing.frame()).toContain('ADD A MODEL PROVIDER');
  });

  it('shows live workers and their separate reasons before the report', async () => {
    const env = plansEnv();
    const session = trackSession(env, 'codex', '/demo', () => true, vi.fn());
    try {
      session.begin('Main').finish(requestRecord({ model: 'flash' }), 'standard');
      session.begin('Agent 1').finish(requestRecord({ model: 'sonnet', reason: 'agent-failed', picked: 'frontier' }), 'frontier');
      session.begin('Agent 2').selected('standard', 'flash', 'demo');
      const w = openApp(env);
      await w.type('tab');
      expect(w.frame()).not.toContain('RANGE');
      expect(w.frame()).toContain('Agent 2');
      expect(w.frame()).toContain('sonnet');
      await w.type('down', 'down');
      expect(w.frame()).toContain('reported a failed attempt');
      await w.resize(60, 16);
      expect(w.frame()).toContain('Agent 1');
      expect(w.frame()).toContain('Frontier');
      await w.type('enter');
      expect(w.frame()).not.toContain('Agent 2');
      await w.type('enter');
      expect(w.frame()).toContain('Agent 2');
      await w.type({ text: 'h' });
      expect(w.frame()).toContain('RANGE');
      await w.type('escape');
      expect(w.frame()).toContain('Agent 2');
    } finally {
      session.close();
    }
  });

  it('shows current sessions alongside history and handles a session ending', async () => {
    const env = plansEnv();
    const first = trackSession(env, 'codex', realpathSync(process.cwd()), () => true, () => {});
    const second = trackSession(env, 'pi', '/elsewhere', () => true, () => {});
    try {
      const w = openApp(env);
      await w.type('tab');
      expect(w.frame()).toContain('SESSION 1 OF 2');
      await w.type('down');
      expect(w.frame()).toContain('SESSION 2 OF 2');
      await w.type('up', { text: 'h' });
      expect(w.frame()).toContain('RANGE');
      await w.type({ text: 's' });
      expect(w.frame()).toContain('SESSION 1 OF 2');
      first.close();
      await w.type({ text: 'r' });
      expect(w.frame()).toContain('ACTIVE');
      second.close();
      await w.type({ text: 'r' });
      expect(w.frame()).toContain('No active sessions');
      expect(w.frame()).not.toContain('RANGE');
    } finally {
      first.close();
      second.close();
    }
  });

  it('sends an obsolete PHANTOM provider to model selection instead of asking for a key', async () => {
    const old = { account: 'phantom', model: 'retired' };
    const env = plansEnv({}, { ...PLANS, accounts: { ...PLANS.accounts, phantom: { provider: 'phantom', signIn: null, host: null } }, tiers: { standard: old, frontier: old } });
    const w = openApp(env);
    await w.type();
    expect(w.frame()).toContain('Replace models');
    expect(w.frame()).not.toContain('Connect phantom');
    await w.type('enter');
    expect(w.frame()).toContain('STANDARD');
  });

  it('offers provider repair when an approved folder cannot use a saved account', async () => {
    const env = plansEnv();
    expect((await cli(['connect', 'claude', '--confirm'], env)).code).toBe(0);
    const w = openApp(env);
    await w.type();
    expect(w.frame()).toContain('needs a key');
    expect(w.frame()).toContain('Connect Vercel');
    await w.type('enter');
    expect(w.frame()).toContain('Vercel');
    expect(w.ends).toEqual([]);
  });

  it('reviews a new folder and starts through its saved approval', async () => {
    const env = plansEnv({ AI_GATEWAY_API_KEY: 'fixture-provider-key' });
    const w = openApp(env);
    await w.resize(60, 16);
    await w.type({ text: '3' });
    expect(w.frame()).toContain('Start Claude Code');
    expect(w.frame()).toContain('tool results');
    expect(w.frame()).toContain('Claude, Codex, OpenCode & Pi workers may use Frontier.');
    expect(w.frame()).toContain('Parallel calls');
    expect(w.frame()).toContain('failed checks');
    expect(w.frame()).toContain('[ Approve & start ]');
    expect(w.frame()).not.toContain('Frontier cap');
    await w.type('enter');
    expect((await cli(['status', '--local'], env)).json().enabled_here).toEqual([]);
    await w.type('enter', 'right', 'enter');
    expect((await cli(['status', '--local'], env)).json().enabled_here).toEqual(['pi', 'opencode', 'claude', 'codex']);
    expect(w.ends).toEqual([{ type: 'agent', agent: 'claude' }]);
  });

  it('keeps same-named folders separate and starts an approved agent', async () => {
    const env = plansEnv({ AI_GATEWAY_API_KEY: 'fixture-provider-key' });
    expect((await cli(['connect', 'codex', '--confirm'], env)).code).toBe(0);
    const other = trackSession(env, 'codex', path.join('/fixtures/another-project', path.basename(process.cwd())), () => true, () => {});
    try {
      other.pending(1);
      const w = openApp(env, async (argv) => (await cli(argv, env)).code, (bin) => bin === 'codex');
      await w.type();
      expect(w.frame()).toContain('Ready');
      expect(w.frame()).toContain('Start ↵');
      expect(w.frame()).not.toContain('1 in flight');
      await w.type({ text: 'o' });
      await w.waitUntilScreenShows('Off · all projects');
      await w.type('enter');
      expect(w.frame()).toContain('Start Codex without PHANTOM?');
      await w.type('escape', { text: '4' }, 'enter');
      expect(w.frame()).toContain('Off · all projects');
      expect(w.ends).toEqual([]);
      await w.type({ text: 'o' });
      await w.waitUntilScreenShows('Ready');
      await w.type('enter');
      expect(w.ends).toEqual([{ type: 'agent', agent: 'codex' }]);
    } finally {
      other.close();
    }
  });

  it('explains the latest routing decision in the live session at the smallest size', async () => {
    const env = plansEnv();
    const codex = trackSession(env, 'codex', realpathSync(process.cwd()), () => true, () => {});
    const pi = trackSession(env, 'pi', '/fixtures/calendar', () => true, () => {});
    try {
      pi.record(requestRecord({ model: 'Demo Flash', reason: 'router:fall_open' }));
      const w = openApp(env);
      await w.resize(60, 16);
      expect(w.frame()).toContain('s details');
      await w.type({ text: 's' });
      expect(w.frame()).toContain('SESSION 1 OF 2');
      expect(w.frame()).toContain('Waiting for first request');
      expect(w.frame()).not.toContain('Routing reason');
      codex.record(requestRecord({ model: 'Demo Sonnet', picked: 'frontier', reason: 'router:capable_hold' }));
      await w.type({ text: 'r' });
      expect(w.frame()).toContain('Frontier · Demo Sonnet');
      expect(w.frame()).toContain('Kept Frontier for continuity with the last step.');
      codex.deny('PHANTOM paused. In-flight model calls can finish.');
      await w.type({ text: 'r' });
      expect(w.frame()).toContain('Request blocked');
      expect(w.frame()).toContain('PHANTOM paused. In-flight model calls can finish.');
      expect(w.frame()).toContain('Previous request');
      await w.type('down');
      expect(w.frame()).toContain('SESSION 2 OF 2');
      expect(w.frame()).toContain('Standard · Demo Flash');
      expect(w.frame()).toContain('Standard default.');
      pi.close();
      await w.type({ text: 'r' });
      expect(w.frame()).toContain('SESSION ENDED');
      await w.type('escape');
      expect(w.frame()).toContain('LIVE SESSIONS');
      expect(w.ends).toEqual([]);
    } finally {
      codex.close();
      pi.close();
    }
  });

  it('keeps the current session visible in the smallest window and shares the CLI routing mode', async () => {
    const env = plansEnv();
    const codex = trackSession(env, 'codex', realpathSync(process.cwd()), () => true, () => {});
    const claude = trackSession(env, 'claude', '/fixtures/billing', () => true, () => {});
    const pi = trackSession(env, 'pi', '/fixtures/calendar', () => true, () => {});
    try {
      codex.pending(1);
      claude.record(requestRecord({ model: 'Demo Flash', reason: 'router:dimensions' }));
      pi.record(requestRecord({ model: 'Demo Reasoning', reason: 'router:dimensions' }));
      const w = openApp(env, async (argv) => (await cli(argv, env)).code, (bin) => bin === 'codex' || INSTALLED(bin));
      await w.resize(60, 16);
      expect(w.frame()).toContain('1 in flight');
      expect(w.frame()).toContain('1–1 OF 3');
      const first = w.frame();
      await w.type({ text: 'j' });
      expect(w.frame()).toContain('2–2 OF 3');
      const second = w.frame();
      await w.type({ text: 'j' });
      expect(w.frame()).toContain('3–3 OF 3');
      expect(first).toContain('Routing 1 request');
      expect(second + w.frame()).toContain('Demo Flash');
      expect(second + w.frame()).toContain('Demo Reasoning');
      await w.type({ text: 'p' });
      await w.waitUntilScreenShows('Paused');
      await w.type({ text: 'o' });
      await w.waitUntilScreenShows('Off · all projects');
      expect(codex.blocked()).toContain('PHANTOM is off');
      await w.type({ text: 'o' });
      await w.waitUntilScreenShows('1 in flight');
      expect(codex.blocked()).toBeNull();
      await w.type({ text: 'q' });
      expect(w.ends).toEqual([{ type: 'exit', code: 0 }]);
    } finally {
      codex.close();
      claude.close();
      pi.close();
    }
  });
});

describe('the unified TUI app: Providers', () => {
  it('Connect via c hotkey records key set --stdin with typed key as input', async () => {
    const key = 'planted-typed-gateway-placeholder';
    const w = openApp(plansEnv());
    await w.type('tab', 'tab', 'down', 'down', { text: 'c' }, { text: key }, 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'key', 'set', 'gateway', '--stdin'], input: key }]);
    expect(w.app.frames.join('')).not.toContain(key);
  });

  it('an account named with a key shows masked while it runs and after', async () => {
    const pastedName = 'planted-0123456789abcdefghij-name';
    const env = plansEnv({}, { ...PLANS, accounts: { ...PLANS.accounts, [pastedName]: { provider: 'zai-coding-plan', signIn: { from: 'env', name: 'ZAI_API_KEY' }, host: null } } });
    let finish = () => {};
    const w = openApp(env, () => new Promise((resolve) => (finish = () => resolve(0))));
    await w.type('tab', 'tab', { text: '/' }, { text: 'planted-0' }, 'enter', { text: 'c' }, { text: 'planted-typed-key-placeholder' }, 'enter');
    finish();
    await w.type();
    expect(w.ran.map((r) => r.argv)).toEqual([['settings', 'key', 'set', pastedName, '--stdin']]);
    expect(w.app.frames.join('')).not.toContain(pastedName);
  });

  it('a pasted key with a trailing newline stays whole until Enter saves it', async () => {
    const key = 'planted-pasted-gateway-placeholder';
    const w = openApp(plansEnv());
    await w.type('tab', 'tab', { text: '/' }, { text: 'gateway' }, 'enter', { text: 'c' }, { text: `\u001B[200~${key}\n\u001B[201~` });
    expect(w.ran).toEqual([]);
    await w.type('enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'key', 'set', 'gateway', '--stdin'], input: key }]);
  });

  it('Sign in on ChatGPT starts settings chatgpt login in-TUI', async () => {
    const w = openApp(plansEnv());
    await w.type('tab', 'tab', 'enter', 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'chatgpt', 'login'] }]);
  });

  it('the / filter narrows the focused provider for hotkeys', async () => {
    const w = openApp(plansEnv({}, SAVED_KEYS));
    await w.type('tab', 'tab', { text: '/' }, { text: 'zai' }, 'enter', { text: 'x' });
    expect(w.ran).toEqual([]);
    expect(w.app.lastFrame() ?? '').toContain('REMOVE THE KEY FOR');
    await w.type('right', 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'key', 'rm', 'zai'] }]);
  });

  it('ignores keys while a command runs and resumes afterwards', async () => {
    let release = () => {};
    const ran: string[][] = [];
    const runCommand: RunCommand = (argv) => {
      ran.push(argv);
      return new Promise((resolve) => (release = () => resolve(0)));
    };
    const ends: WorkspaceEnd[] = [];
    const app = render(<Workspace env={plansEnv({}, SAVED_KEYS)} runCommand={runCommand} installed={INSTALLED} onEnd={(end) => ends.push(end)} />);
    const write = async (...keys: string[]) => {
      for (const key of keys) {
        await settle();
        app.stdin.write(key);
      }
      await settle();
    };
    await write(KEYS.tab, KEYS.tab, '/', 'zai', KEYS.enter, 'x', KEYS.right, KEYS.enter);
    await write('q');
    expect(ran).toEqual([['settings', 'key', 'rm', 'zai']]);
    expect(ends).toEqual([]);
    release();
    await write('q');
    expect(ends).toEqual([{ type: 'exit', code: 0 }]);
  });
});

describe('the workspace app: failure recovery & CLI execution', () => {
  it('a read failure after a command recovers instead of getting stuck', async () => {
    const env = plansEnv({}, SAVED_KEYS);
    const w = openApp(env, () => {
      mkdirSync(requestLogPaths(env).current, { recursive: true });
      return 0;
    });
    await w.type('tab', 'tab', { text: '/' }, { text: 'zai' }, 'enter', { text: 'x' }, 'right', 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'key', 'rm', 'zai'] }]);
    await w.type({ text: 'q' });
    expect(w.ends).toEqual([{ type: 'exit', code: 0 }]);
  });

  it('key set --stdin reads input instead of stdin and prints no key', async () => {
    const env = plansEnv();
    const key = 'planted-input-gateway-placeholder';
    let printed = '';
    const code = await run(['settings', 'key', 'set', 'gateway', '--stdin'], env, { stdout: (s) => void (printed += s), stderr: (s) => void (printed += s), input: key });
    expect(code).toBe(0);
    const account = readLocalConfig(env).accounts.gateway;
    expect(!isPlanAccount(account) && resolveKey(env, 'gateway', account)).toEqual({ found: true, key });
    expect(printed).not.toContain(key);
  });
});

describe('the unified TUI app: Settings instant-save', () => {
  const zaiEnv = () => {
    const env = plansEnv();
    saveCatalog(env, modelsDevCatalog(ZAI_PLAN));
    return env;
  };

  it('picking glm-5.3 for Standard instant-saves settings --standard zai:glm-5.3', async () => {
    const w = openApp(zaiEnv());
    await w.type('shift-tab', 'enter', { text: 'glm-5.3' }, 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', '--standard', 'zai:glm-5.3'] }]);
  });

  it('draws ROUTING, inline Sensitivity radio, DATA checkboxes, and row help', async () => {
    const w = openApp(zaiEnv());
    await w.type('shift-tab', 'down', 'down');
    const frame = w.app.lastFrame() ?? '';
    expect(frame).toMatch(/ROUTING ─+/);
    expect(frame).toMatch(/FRONTIER USE +\(●\) Balanced +\( \) More +\( \) Most/);
    expect(frame).toMatch(/DATA ─+/);
    expect(frame).toContain('[✓] Local request log');
    expect(frame).toContain('[ ] Improve AI model');
    expect(frame).not.toContain('[ Save ]');
    await w.type('enter');
    expect(w.ran).toEqual([{ argv: ['settings', '--sensitivity', 'conservative'] }]);
    await w.type('down', { text: ' ' });
    expect(w.ran.at(-1)).toEqual({ argv: ['settings', '--log', 'off'] });
  });
});

describe('the unified TUI app: what Routing explains and what it warns about', () => {
  const routingFrame = async (env: Env, ...keys: Typed[]) => {
    const w = openApp(env);
    await w.type('shift-tab', ...keys);
    return w.app.lastFrame() ?? '';
  };
  const lineOf = (frame: string, name: string) => frame.split('\n').find((line) => line.includes(name) && line.includes('▾')) ?? '';

  it.each(SENSITIVITIES)('the help under Sensitivity describes the highlighted value when it is %s', async (sensitivity) => {
    const frame = await routingFrame(plansEnv({}, { ...PLANS, sensitivity }), 'down', 'down');
    expect(frame).toContain(SENSITIVITY_HELP[sensitivity]);
    expect(frame).not.toContain('keep more tasks on Standard');
  });

  it.each(SENSITIVITIES)('the help for %s fits an 80 column terminal without being cut', (sensitivity) => {
    expect(SENSITIVITY_HELP[sensitivity].length).toBeLessThanOrEqual(80 - 4);
  });

  it.each([
    { zaiKey: '', gatewayKey: 'planted-gateway-placeholder', standardWarns: true, frontierWarns: false },
    { zaiKey: 'planted-zai-placeholder', gatewayKey: '', standardWarns: false, frontierWarns: true },
    { zaiKey: 'planted-zai-placeholder', gatewayKey: 'planted-gateway-placeholder', standardWarns: false, frontierWarns: false },
    { zaiKey: '', gatewayKey: '', standardWarns: true, frontierWarns: true },
  ])('a tier warns beside its model exactly when its own account has no key: zai "$zaiKey", gateway "$gatewayKey"', async ({ zaiKey, gatewayKey, standardWarns, frontierWarns }) => {
    const frame = await routingFrame(plansEnv({ ZAI_API_KEY: zaiKey, AI_GATEWAY_API_KEY: gatewayKey }));
    expect(lineOf(frame, 'STANDARD').includes('! needs a key')).toBe(standardWarns);
    expect(lineOf(frame, 'FRONTIER').includes('! needs a key')).toBe(frontierWarns);
  });
  it('keeps the whole model and provider name beside a warning when the terminal has room', async () => {
    const frame = await routingFrame(plansEnv({ ZAI_API_KEY: 'planted-zai-placeholder', AI_GATEWAY_API_KEY: '' }));
    const frontier = lineOf(frame, 'FRONTIER');
    expect(frontier).toContain('anthropic/claude-sonnet-5.5 · Vercel AI Gateway');
    expect(frontier).toContain('! needs a key');
  });
});

describe('the unified TUI app: add provider flow', () => {
  it('no tab renders an env or saved key', async () => {
    const fromVariable = 'planted-zai-variable-placeholder-123456';
    const saved = 'planted-gateway-saved-placeholder-123456';
    const env = plansEnv({ ZAI_API_KEY: fromVariable }, { ...PLANS, accounts: { ...PLANS.accounts, gateway: { provider: 'vercel', signIn: { from: 'saved' }, host: null } } });
    writeSecret(env, savedKeyPath(env, 'gateway'), saved);
    const w = openApp(env);
    await w.type('tab', 'tab', 'down', 'tab', 'down', 'tab', 'right');
    const drawn = w.app.frames.join('');
    expect(drawn).not.toContain(fromVariable);
    expect(drawn).not.toContain(saved);
  });

  it('two accounts of one kind run commands independently via filter + x', async () => {
    const env = plansEnv({}, { ...SAVED_KEYS, accounts: { ...SAVED_KEYS.accounts, 'gateway-work': { provider: 'vercel', signIn: { from: 'saved' }, host: null } } });
    const work = openApp(env);
    await work.type('tab', 'tab', { text: '/' }, { text: 'gateway-work' }, 'enter', { text: 'x' }, 'right', 'enter');
    expect(work.ran).toEqual([{ argv: ['settings', 'key', 'rm', 'gateway-work'] }]);
    const plain = openApp(env);
    await plain.type('tab', 'tab', { text: '/' }, { text: 'gateway' }, 'enter', { text: 'x' }, 'right', 'enter');
    expect(plain.ran).toEqual([{ argv: ['settings', 'key', 'rm', 'gateway'] }]);
  });

  it('adds a catalog API key provider in Providers and picks its model for Standard in Settings', async () => {
    const env = plansEnv();
    const key = 'planted-deepseek-key-placeholder';
    const w = openApp(env, async (argv) => {
      if (argv[0] === 'settings' && argv[1] === 'key' && argv[2] === 'set' && argv[3] === 'deepseek') {
        const nextConfig = {
          ...PLANS,
          accounts: { ...PLANS.accounts, deepseek: { provider: 'deepseek', signIn: { from: 'env', name: 'DEEPSEEK_API_KEY' } as const, host: null } },
        };
        env.DEEPSEEK_API_KEY = key;
        writeLocalConfig(env, nextConfig);
      }
      return 0;
    });
    await w.type('tab', 'tab', { text: 'a' }, { text: 'deepseek' }, 'enter', { text: key }, 'enter');
    await settle();
    expect(w.app.lastFrame() ?? '').toContain('Access has not been verified.');
    await w.type('enter');
    await settle();
    const dropdownFrame = w.app.lastFrame() ?? '';
    expect(dropdownFrame).toContain('DeepSeek');
    expect(dropdownFrame).toContain('deepseek-v4-flash');
    expect(dropdownFrame).not.toContain('glm-5.3-flash');
    await w.type('enter');
    expect(w.ran.at(-1)).toEqual({ argv: ['settings', '--standard', 'deepseek:deepseek-v4-flash'] });
  });
});

const INK_TESTING_LIBRARY_COLUMNS = 100;

describe('the unified TUI app: the PHANTOM wordmark on the Agent tab', () => {
  it('shows the whole wordmark, every row as drawn, with the two columns of margin on each side', async () => {
    const w = openApp(plansEnv());
    await w.type();
    const frameLines = (w.app.lastFrame() ?? '').split('\n');
    const bannerLines = frameLines.filter((line) => /[█▀▄]/.test(line) && !/[A-Za-z]/.test(line));
    expect(bannerLines.length).toBeGreaterThanOrEqual(3);
    expect(bannerLines.map((line) => line.trimEnd())).toEqual(wordmark(INK_TESTING_LIBRARY_COLUMNS - 4, bannerLines.length).map((line) => `  ${line}`.trimEnd()));
  });
});

describe('the workspace as the terminal and saved state change', () => {
  it('waits for a usable terminal size and reloads settings changed on disk', async () => {
    const env = plansEnv();
    const w = openApp(env);
    await w.resize(59, 24);
    expect(w.frame()).toContain('Make the window at least');
    await w.type('tab', 'tab', 'enter');
    expect(w.ran).toEqual([]);
    await w.resize(100, 30);
    await w.type('shift-tab');
    expect(w.frame()).toContain('(●) Balanced');
    writeLocalConfig(env, { ...PLANS, sensitivity: 'strict', log: false });
    await w.type({ text: 'r' });
    expect(w.frame()).toContain('(●) Most');
    expect(w.frame()).toContain('[ ] Local request log');
  });

  it('keeps the focused provider and its actions when the panes stack and split again', async () => {
    const w = openApp(plansEnv({}, SAVED_KEYS));
    await w.type('tab', 'tab', 'down', 'down', 'enter', 'right', 'right');
    await w.resize(70, 24);
    expect(w.frame()).toMatch(/ACCOUNT +STATE +FROM +USED FOR/);
    expect(w.frame()).toContain('Remove (x)');
    await w.resize(190, 56);
    expect(w.frame()).toContain('ROUTING NOW');
    await w.type('enter');
    expect(w.frame()).toMatch(/REMOVE THE KEY FOR.*GATEWAY/);
    await w.type('right', 'left', 'enter');
    expect(w.ran).toEqual([]);
    await w.type('down', 'enter');
    expect(w.frame()).toContain('ADD A MODEL PROVIDER');
  });

  it('restores the provider search after browsing the catalog and opening a key prompt', async () => {
    const w = openApp(plansEnv());
    await w.type('tab', 'tab', { text: '/' }, { text: 'gate' }, 'backspace', 'down', { text: 'a' });
    expect(w.frame()).toContain('ADD A MODEL PROVIDER');
    await w.type('down', 'up', { text: 'deepseek' }, 'enter');
    await w.type('ctrl-k', { text: 'example-service' }, 'backspace');
    expect(w.frame()).toContain('example-servic');
    await w.type('ctrl-k', { text: 'planted-one-time-key' });
    expect(w.frame()).not.toContain('planted-one-time-key');
    await w.type('escape');
    expect(w.frame()).toContain('ADD A MODEL PROVIDER');
    expect(w.frame()).toContain('deepseek');
    await w.type('escape');
    expect(w.frame()).toContain('gat');
    expect(w.frame()).toContain('Vercel AI Gateway');
    expect(w.ran).toEqual([]);
  });

  it('shows the browser code, cancels the first sign-in, and accepts the next result', async () => {
    let firstSignal: AbortSignal | undefined;
    let finishSignIn!: (code: number) => void;
    const w = openApp(plansEnv(), async (_argv, options) => {
      const signal = options?.signal;
      options?.output?.('Open https://auth.openai.com/codex/device in your browser\n');
      options?.output?.('and enter the code ABCD-EFGH\n');
      if (!firstSignal) {
        firstSignal = signal;
        return new Promise((resolve) => signal?.addEventListener('abort', () => resolve(130), { once: true }));
      }
      return new Promise((resolve) => { finishSignIn = resolve; });
    });
    await w.type('tab', 'tab', 'enter', 'enter');
    expect(w.frame()).toContain('ABCD-EFGH');
    expect(w.frame()).toContain('https://auth.openai.com/codex/device');
    await w.type('down', { text: 'q' }, 'escape');
    expect(firstSignal?.aborted).toBe(true);
    expect(w.ends).toEqual([]);
    expect(w.frame()).toContain('Sign-in cancelled');
    await w.type({ text: 'a' }, { text: 'chatgpt' }, 'enter');
    expect(w.frame()).toContain('ABCD-EFGH');
    finishSignIn(0);
    await vi.waitFor(() => {
      expect(w.frame()).toContain('PROVIDERS');
      expect(w.frame()).not.toContain('ABCD-EFGH');
    });
    expect(w.frame()).not.toContain('Waiting for your browser approval');
    expect(w.ran).toEqual(Array.from({ length: 2 }, () => ({ argv: ['settings', 'chatgpt', 'login'] })));
  });

  it('offers sign-out when plan access was declined and only signs out after confirmation', async () => {
    const env = plansEnv();
    saveCredentials(env, {
      email: 'person@example.com', issuer: 'https://auth.openai.com', subject: 'test-user',
      client_id: 'test-client', ext_agent_host_id: 'test-host', id_token: 'test-id',
      access_token: 'test-access', refresh_token: 'test-refresh', token_type: 'Bearer',
      expires_in: 3600, scopes: ['openid'], saved_at: new Date().toISOString(),
    });
    const w = openApp(env);
    await w.resize(120, 40);
    await w.type('tab', 'tab');
    expect(w.frame()).toContain('ChatGPT plan use is not allowed');
    expect(w.frame()).toContain('Sign out (x)');
    await w.type({ text: 'x' }, 'enter');
    expect(w.ran).toEqual([]);
    await w.type({ text: 'x' }, 'right', 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'chatgpt', 'logout'] }]);
  });

  it('browses connected providers and clears a search that matches no models', async () => {
    const env = plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder' });
    saveCatalog(env, modelsDevCatalog(ZAI_PLAN));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(GATEWAY_LIST)));
    const w = openApp(env);
    await w.resize(120, 34);
    await w.type('shift-tab', 'enter');
    expect(w.frame()).toContain('STANDARD MODEL');
    expect(w.frame()).toContain('glm-5.4');
    await w.type('left', 'up', 'down', 'right');
    expect(w.frame()).toContain('← providers');
    await w.type({ text: 'no-such-model' });
    expect(w.frame()).toContain('No matches');
    await w.type('backspace');
    expect(w.frame()).toContain('no-such-mode');
    await w.type('escape');
    expect(w.ran).toEqual([]);
  });

  it('keeps a typed fallback when a provider model list fails', async () => {
    const env = plansEnv({ AI_GATEWAY_API_KEY: 'planted-gateway-placeholder' });
    saveCatalog(env, modelsDevCatalog(ZAI_PLAN));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { message: 'Unavailable' } }, { status: 503 })));
    const w = openApp(env);
    await w.resize(120, 34);
    await w.type('shift-tab', 'down', 'enter');
    expect(w.frame()).toContain('FRONTIER MODEL');
    await w.type({ text: 'gateway:vendor/custom-model' });
    expect(w.frame()).toContain('Use gateway:vendor/custom-model');
    await w.type('enter');
    expect(w.ran).toEqual([{ argv: ['settings', '--frontier', 'gateway:vendor/custom-model'] }]);
  });

  it('holds the first model choice until both tiers are ready to save', async () => {
    const env = plansEnv();
    writeLocalConfig(env, { ...PLANS, tiers: null });
    saveCatalog(env, modelsDevCatalog(ZAI_PLAN));
    const w = openApp(env);
    await w.type('shift-tab', 'enter', { text: 'glm-5.3' }, 'enter');
    expect(w.ran).toEqual([]);
    expect(w.frame()).toContain('glm-5.3');
    await w.type('up', 'down', 'enter', { text: 'glm-5.4' }, 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', '--standard', 'zai:glm-5.3', '--frontier', 'zai:glm-5.4'] }]);
  });

  it('stays in the workspace when the selected agent is missing', async () => {
    const w = openApp(plansEnv(), () => 0, () => false);
    await w.type('down', 'enter', { text: '1' });
    expect(w.ran).toEqual([]);
    expect(w.ends).toEqual([]);
    expect(w.frame()).toContain('Not installed');
  });

  it('asks for consent before enabling Improve AI model and turns it off immediately', async () => {
    const env = plansEnv();
    const w = openApp(env, async (argv) => {
      writeLocalConfig(env, { ...PLANS, improveAiModel: argv.at(-1) === 'on' });
      return 0;
    });
    await w.type('shift-tab', 'down', 'down', 'down', 'down', { text: ' ' });
    expect(w.frame()).toContain('Turn on');
    await w.type('right', 'left', 'enter');
    expect(w.ran).toEqual([]);
    await w.type('enter', 'right', 'enter');
    await w.type({ text: ' ' });
    expect(w.ran).toEqual([
      { argv: ['settings', '--improve-ai-model', 'on'] },
      { argv: ['settings', '--improve-ai-model', 'off'] },
    ]);
    await w.resize(60, 16);
    await w.type({ text: ' ' });
    expect(w.frame()).toContain('Make the window taller');
    expect(w.ran).toHaveLength(2);
  });

  it('shows the failing setting command and clears the error when focus moves', async () => {
    const w = openApp(plansEnv(), async (argv, options) => {
      if (!argv.includes('--log')) options?.output?.('phantom: Could not save.\n\nThe folder is read-only.\n');
      return 1;
    });
    await w.resize(100, 36);
    await w.type('shift-tab', 'down', 'down', 'enter');
    expect(w.frame()).toContain('Could not save.');
    expect(w.frame()).toContain('The folder is read-only.');
    await w.type('down');
    expect(w.frame()).not.toContain('Could not save.');
    await w.type('enter');
    expect(w.frame()).toContain('phantom settings --log off');
    expect(w.frame()).not.toContain('The folder is read-only.');
  });

  it('shows activity for the last agent and changes the report range without losing older rows', async () => {
    const env = plansEnv();
    const now = Date.now();
    rememberAgentRun(env, 'claude', new Date(now - 5 * 60_000));
    const log = requestLog({ env, warn: (message) => { throw Error(message); } });
    for (let index = 0; index < 8; index++) {
      const failed = index === 0;
      log.write({
        v: 2, at: new Date(now - (index === 7 ? 2 * 86_400_000 : 1000 * index)).toISOString(),
        id: `request-${index}`, run: 'test-run', phantom: '1.12.1', sensitivity: 'balanced',
        conversation: 'test-conversation', messages: 1, stream: false,
        picked: index % 2 === 0 ? 'standard' : 'frontier', reason: 'router:dimensions',
        account: 'test-provider', model: `test-model-${index}`, status: failed ? 503 : 200,
        outcome: failed ? 'upstream-error' : 'ok', ms: { decide: 1, first_byte: 2, total: 3 },
        tokens: { in: 100, out: 10 },
        signals: { messages: 1, user_turns: 1, tool_calls: 0, tool_errors_last_turn: 0, images: 0, tool_schemas: 0, tool_schema_bytes: 0, tokens_est: 100 },
      });
    }
    await log.idle();
    const w = openApp(env);
    await w.resize(120, 40);
    expect(w.frame()).toContain('last used 5m ago');
    expect(w.frame()).toContain('7 REQUESTS');
    await w.resize(70, 20);
    expect(w.frame()).toContain('PHANTOM');
    expect(w.frame()).not.toContain('LAST 24 HOURS');
    await w.type('tab', 'enter', 'right');
    expect(w.frame()).toContain('8 REQUESTS');
    expect(w.frame()).toContain('1 FAILED');
    expect(w.frame()).toMatch(/\(●\) 7 days/);
    await w.type('down', 'down', 'down');
    expect(w.frame()).toContain('↑↓ scroll');
    await w.resize(190, 56);
    expect(w.frame()).toContain('test-model-7');
    expect(w.frame()).toContain('8 REQUESTS');
    await w.type('up', 'escape');
    expect(w.frame()).toContain('No active sessions');
    await w.type('escape');
    expect(w.frame()).toContain('AGENTS');
  });
});
