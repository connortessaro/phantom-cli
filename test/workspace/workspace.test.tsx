import { describe, it, expect, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { run } from '../../src/cli/run.mts';
import type { RunCommand } from '../../src/core/helpers.mts';
import { writeSecret } from '../../src/core/secrets.mts';
import { SENSITIVITIES, isPlanAccount, readLocalConfig } from '../../src/local/config.mts';
import { resolveKey, savedKeyPath } from '../../src/local/keys.mts';
import { requestLogPaths } from '../../src/local/request-log.mts';
import { savePhantomSignIn } from '../../src/agents/phantom-key.mts';
import { mkdirSync } from 'node:fs';
import { wordmark } from '../../src/core/brand.mts';
import { SENSITIVITY_HELP } from '../../src/workspace/routing.tsx';
import { Workspace, type WorkspaceEnd } from '../../src/workspace/workspace.tsx';
import { cleanDirs, tenv, type Env } from '../helpers/env.ts';
import { BASE, json, stubFetch } from '../helpers/fetch.ts';
import { ZAI_PLAN, modelsDevCatalog, saveCatalog } from '../helpers/catalog.ts';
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

function openApp(env: Env, answer: (argv: string[]) => number | Promise<number> = () => 0) {
  const ran: Ran[] = [];
  const ends: WorkspaceEnd[] = [];
  const runCommand: RunCommand = async (argv, options = {}) => {
    ran.push(options.input === undefined ? { argv } : { argv, input: options.input });
    return answer(argv);
  };
  const app = render(<Workspace env={env} runCommand={runCommand} installed={INSTALLED} onEnd={(end) => ends.push(end)} />);
  const type = async (...keys: Typed[]) => {
    await settle();
    for (const key of keys) {
      app.stdin.write(typeof key === 'string' ? KEYS[key] : key.text);
      await settle();
    }
  };
  return { ran, ends, type, app };
}

afterEach(cleanDirs);

describe('the unified TUI app: Agent, Help, and Navigation', () => {
  it('Esc returns to Agent without quitting, and q quits cleanly', async () => {
    const w = openApp(plansEnv());
    await w.type('tab', 'tab', 'escape');
    expect(w.ends).toEqual([]);
    await w.type('escape');
    expect(w.ends).toEqual([]);
    expect(w.ran).toEqual([]);
    await w.type({ text: 'q' });
    expect(w.ends).toEqual([{ type: 'exit', code: 0 }]);
  });

  it('? opens Help overlay and Esc closes back to current tab', async () => {
    const w = openApp(plansEnv());
    await w.type('tab', { text: '?' });
    expect(w.app.lastFrame() ?? '').toContain('KEYBOARD SHORTCUTS');
    await w.type('escape');
    expect(w.app.lastFrame() ?? '').toContain('PROVIDERS');
    expect(w.ends).toEqual([]);
  });

  it('Ctrl+C leaves with 130', async () => {
    const w = openApp(plansEnv());
    await w.type('tab', 'down', 'ctrl-c');
    expect(w.ends).toEqual([{ type: 'exit', code: 130 }]);
  });

  it('with no local.json, Agent shows setup CTA that jumps into Providers on Enter', async () => {
    const w = openApp(tenv({ NO_COLOR: '1' }));
    await w.type();
    const home = w.app.lastFrame() ?? '';
    expect(home).toContain('Connect an account, pick models, then sign in to Phantom.');
    expect(home).toContain('Open Providers');
    await w.type('enter');
    expect(w.ends).toEqual([]);
    expect(w.app.lastFrame() ?? '').toContain('ADD A MODEL PROVIDER');
  });

  it('Enter or 1-4 on an installed agent closes the workspace to start it', async () => {
    const w = openApp(plansEnv({ PHANTOM_API_KEY: 'test-phantom' }));
    await w.type('down', 'down', 'enter');
    expect(w.ends).toEqual([{ type: 'agent', agent: 'claude' }]);
  });
});

describe('the unified TUI app: Providers', () => {
  it('Connect via c hotkey records key set --stdin with typed key as input', async () => {
    const key = 'planted-typed-gateway-placeholder';
    const w = openApp(plansEnv());
    await w.type('tab', 'down', 'down', { text: 'c' }, { text: key }, 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'key', 'set', 'gateway', '--stdin'], input: key }]);
    expect(w.app.frames.join('')).not.toContain(key);
  });

  it('an account named with a key shows masked while it runs and after', async () => {
    const pastedName = 'planted-0123456789abcdefghij-name';
    const env = plansEnv({}, { ...PLANS, accounts: { ...PLANS.accounts, [pastedName]: { provider: 'zai-coding-plan', signIn: { from: 'env', name: 'ZAI_API_KEY' } } } });
    let finish = () => {};
    const w = openApp(env, () => new Promise((resolve) => (finish = () => resolve(0))));
    await w.type('tab', { text: '/' }, { text: 'planted-0' }, 'enter', { text: 'c' }, { text: 'planted-typed-key-placeholder' }, 'enter');
    finish();
    await w.type();
    expect(w.ran.map((r) => r.argv)).toEqual([['settings', 'key', 'set', pastedName, '--stdin']]);
    expect(w.app.frames.join('')).not.toContain(pastedName);
  });

  it('a pasted key with a trailing newline stays whole until Enter saves it', async () => {
    const key = 'planted-pasted-gateway-placeholder';
    const w = openApp(plansEnv());
    await w.type('tab', { text: '/' }, { text: 'gateway' }, 'enter', { text: 'c' }, { text: `\u001B[200~${key}\n\u001B[201~` });
    expect(w.ran).toEqual([]);
    await w.type('enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'key', 'set', 'gateway', '--stdin'], input: key }]);
  });

  it('Sign in on ChatGPT starts settings chatgpt login in-TUI', async () => {
    const w = openApp(plansEnv());
    await w.type('tab', 'enter', 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'chatgpt', 'login'] }]);
  });

  it('the / filter narrows the focused provider for hotkeys', async () => {
    const w = openApp(plansEnv({}, SAVED_KEYS));
    await w.type('tab', { text: '/' }, { text: 'zai' }, 'enter', { text: 'x' });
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
    await write(KEYS.tab, '/', 'zai', KEYS.enter, 'x', KEYS.right, KEYS.enter);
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
    await w.type('tab', { text: '/' }, { text: 'zai' }, 'enter', { text: 'x' }, 'right', 'enter');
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
    await w.type('tab', 'tab', 'enter', { text: 'glm-5.3' }, 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', '--standard', 'zai:glm-5.3'] }]);
  });

  it('draws ROUTING, inline Sensitivity radio, DATA checkboxes, and row help', async () => {
    const w = openApp(zaiEnv());
    await w.type('tab', 'tab', 'down', 'down');
    const frame = w.app.lastFrame() ?? '';
    expect(frame).toMatch(/ROUTING ─+/);
    expect(frame).toMatch(/SENSITIVITY +\(●\) balanced +\( \) conservative +\( \) strict/);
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
    await w.type('tab', 'tab', ...keys);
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

describe('the unified TUI app: Phantom AI scopes & add provider flow', () => {
  const phantomEnv = () => {
    const env = plansEnv();
    savePhantomSignIn(env, 'sk-phantom-planted-sign-in', env.PHANTOM_BASE_URL);
    saveCatalog(env, modelsDevCatalog(ZAI_PLAN));
    stubFetch((url) => {
      if (url === `${BASE}/models`) {
        return json({
          data: [
            { id: 'phantom', kind: 'chat', capabilities: [] },
            { id: 'phantom:free', kind: 'chat', free: true, capabilities: [] },
            { id: 'phantom:private', kind: 'chat', zdr: true, capabilities: [] },
            { id: 'meta/muse-ember-1.1', kind: 'chat', zdr: true, capabilities: [] },
            { id: 'quiverai/arrow-2.5', kind: 'chat', free: true, capabilities: [] },
          ],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    return env;
  };

  it.each(['quiverai/arrow-2.5', 'meta/muse-ember-1.1'])('Gateway filters restrict Enter to the displayed model %s', async model => {
    const w = openApp(phantomEnv());
    await w.type('tab', 'tab', 'enter');
    await settle();
    expect(w.app.lastFrame()).not.toContain('Free    ZDR');
    await w.type('left', 'up', 'right', 'right');
    if (model.startsWith('meta')) await w.type('right');
    const frame = w.app.lastFrame() ?? '';
    expect(frame).toContain('Phantom AI');
    expect(frame).toContain(model);
    expect(frame).not.toContain('phantom:free');
    expect(frame).not.toContain('phantom:zdr');
    await w.type('enter');
    expect(w.ran).toEqual([{ argv: ['settings', '--standard', 'phantom:' + model] }]);
  });

  it('no tab renders an env or saved key', async () => {
    const fromVariable = 'planted-zai-variable-placeholder-123456';
    const saved = 'planted-gateway-saved-placeholder-123456';
    const env = plansEnv({ ZAI_API_KEY: fromVariable }, { ...PLANS, accounts: { ...PLANS.accounts, gateway: { provider: 'vercel', signIn: { from: 'saved' } } } });
    writeSecret(env, savedKeyPath(env, 'gateway'), saved);
    const w = openApp(env);
    await w.type('tab', 'down', 'tab', 'down', 'tab', 'right');
    const drawn = w.app.frames.join('');
    expect(drawn).not.toContain(fromVariable);
    expect(drawn).not.toContain(saved);
  });

  it('two accounts of one kind run commands independently via filter + x', async () => {
    const env = plansEnv({}, { ...SAVED_KEYS, accounts: { ...SAVED_KEYS.accounts, 'gateway-work': { provider: 'vercel', signIn: { from: 'saved' }, host: null } } });
    const work = openApp(env);
    await work.type('tab', { text: '/' }, { text: 'gateway-work' }, 'enter', { text: 'x' }, 'right', 'enter');
    expect(work.ran).toEqual([{ argv: ['settings', 'key', 'rm', 'gateway-work'] }]);
    const plain = openApp(env);
    await plain.type('tab', { text: '/' }, { text: 'gateway' }, 'enter', { text: 'x' }, 'right', 'enter');
    expect(plain.ran).toEqual([{ argv: ['settings', 'key', 'rm', 'gateway'] }]);
  });

  it('adds a catalog API key provider in Providers and picks its model for Standard in Settings', async () => {
    const env = plansEnv();
    const key = 'planted-deepseek-key-placeholder';
    const w = openApp(env, async (argv) => {
      if (argv[0] === 'settings' && argv[1] === 'key' && argv[2] === 'set' && argv[3] === 'deepseek') {
        const nextConfig = {
          ...PLANS,
          accounts: { ...PLANS.accounts, deepseek: { provider: 'deepseek', signIn: { from: 'env', name: 'DEEPSEEK_API_KEY' } as const } },
        };
        env.DEEPSEEK_API_KEY = key;
        const { writeLocalConfig } = await import('../../src/local/config.mts');
        writeLocalConfig(env, nextConfig);
      }
      return 0;
    });
    await w.type('tab', { text: 'a' }, { text: 'deepseek' }, 'enter', { text: key }, 'enter');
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
