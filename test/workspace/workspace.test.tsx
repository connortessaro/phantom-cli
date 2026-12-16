import { describe, it, expect, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { run } from '../../src/cli/run.mts';
import type { RunCommand } from '../../src/core/helpers.mts';
import { writeSecret } from '../../src/core/secrets.mts';
import { isPlanAccount, readLocalConfig } from '../../src/local/config.mts';
import { resolveKey, savedKeyPath } from '../../src/local/keys.mts';
import { requestLogPaths } from '../../src/local/request-log.mts';
import { savePhantomSignIn } from '../../src/agents/phantom-key.mts';
import { mkdirSync } from 'node:fs';
import { TIER_ROWS } from '../../src/workspace/data.mts';
import { Workspace, type WorkspaceEnd } from '../../src/workspace/workspace.tsx';
import { cleanDirs, tenv, type Env } from '../helpers/env.ts';
import { BASE, json, stubFetch } from '../helpers/fetch.ts';
import { ZAI_PLAN, modelsDevCatalog, saveCatalog } from '../helpers/catalog.ts';
import { INSTALLED, PLANS, SAVED_KEYS, plansEnv } from './helpers.ts';

const KEYS = { up: '\u001B[A', down: '\u001B[B', right: '\u001B[C', left: '\u001B[D', enter: '\r', escape: '\u001B', backspace: '\u007F', 'ctrl-c': '\u0003' } as const;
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

describe('the workspace app', () => {
  it('Esc from Home leaves with 0 and runs nothing', async () => {
    const w = openApp(plansEnv());
    await w.type('escape');
    expect(w.ends).toEqual([{ type: 'exit', code: 0 }]);
    expect(w.ran).toEqual([]);
  });

  it('Ctrl+C leaves with 130', async () => {
    const w = openApp(plansEnv());
    await w.type('right', 'down', 'ctrl-c');
    expect(w.ends).toEqual([{ type: 'exit', code: 130 }]);
  });

  it('with no local.json, Home says routing is not set up and Enter on an agent starts nothing', async () => {
    const w = openApp(tenv({ NO_COLOR: '1' }));
    await w.type();
    const home = w.app.lastFrame() ?? '';
    expect(home).toContain('No routing set up yet');
    expect(home).not.toContain('deepseek-v4.1-flash-1017');
    expect(home).not.toContain('claude-sonnet-5.5');
    await w.type('right', 'right', 'right', 'down', 'enter');
    expect(w.ends).toEqual([]);
    expect(w.app.lastFrame() ?? '').toContain('set up routing in Settings first');
  });

  it('Enter on an installed agent closes the workspace to start it', async () => {
    const w = openApp(plansEnv());
    await w.type('left', 'left', 'down', 'down', 'down', 'enter');
    expect(w.ends).toEqual([{ type: 'agent', agent: 'claude' }]);
  });
});

describe('the workspace app: Accounts', () => {
  it('Connect on a key account records key set <account> --stdin with the typed key as its input', async () => {
    const key = 'planted-typed-gateway-placeholder';
    const w = openApp(plansEnv());
    await w.type('right', 'down', { text: 'gateway' }, 'enter', 'enter', 'enter', { text: key }, 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'key', 'set', 'gateway', '--stdin'], input: key }]);
    expect(w.app.frames.join('')).not.toContain(key);
  });

  it('an account named with a key shows masked in the command it runs, while it runs and after', async () => {
    const pastedName = 'planted-0123456789abcdefghij-name';
    const env = plansEnv({}, { ...PLANS, accounts: { ...PLANS.accounts, [pastedName]: { provider: 'zai-coding-plan', signIn: { from: 'env', name: 'ZAI_API_KEY' } } } });
    let finish = () => {};
    const w = openApp(env, () => new Promise((resolve) => (finish = () => resolve(0))));
    await w.type('right', 'down', { text: 'planted-0' }, 'enter', 'enter', 'enter', { text: 'planted-typed-key-placeholder' }, 'enter');
    finish();
    await w.type();
    expect(w.ran.map((r) => r.argv)).toEqual([['settings', 'key', 'set', pastedName, '--stdin']]);
    const drawn = w.app.frames.join('');
    expect(drawn).not.toContain(pastedName);
  });

  it('a pasted key with a line break on the end goes into the box whole, and only Enter saves it', async () => {
    const key = 'planted-pasted-gateway-placeholder';
    const w = openApp(plansEnv());
    await w.type('right', 'down', { text: 'gateway' }, 'enter', 'enter', 'enter', { text: `\u001B[200~${key}\n\u001B[201~` });
    expect(w.ran).toEqual([]);
    await w.type('enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'key', 'set', 'gateway', '--stdin'], input: key }]);
  });

  it('Sign in on ChatGPT records settings chatgpt login', async () => {
    const w = openApp(plansEnv());
    await w.type('right', 'down', { text: 'chatgpt' }, 'enter', 'enter', 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'chatgpt', 'login'] }]);
  });

  it('the filter decides which account the next Enter acts on', async () => {
    const w = openApp(plansEnv({}, SAVED_KEYS));
    await w.type('right', 'down', { text: 'zai' }, 'enter', 'enter', 'right', 'right', 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'key', 'rm', 'zai'] }]);
  });

  it('keys pressed while a command runs do nothing, and the workspace takes keys again once it ends', async () => {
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
    await write(KEYS.right, KEYS.down, 'zai', KEYS.enter, KEYS.enter, KEYS.right, KEYS.right, KEYS.enter);
    await write(KEYS.enter, KEYS.escape, KEYS.escape);
    expect(ran).toEqual([['settings', 'key', 'rm', 'zai']]);
    expect(ends).toEqual([]);
    release();
    await write(KEYS.escape, KEYS.escape, KEYS.escape, KEYS.escape);
    expect(ends).toEqual([{ type: 'exit', code: 0 }]);
  });
});

describe('the workspace app: a failure after a command', () => {
  it('a read that fails after a command leaves the workspace taking keys, not stuck on the running command', async () => {
    const env = plansEnv({}, SAVED_KEYS);
    const w = openApp(env, () => {
      mkdirSync(requestLogPaths(env).current, { recursive: true });
      return 0;
    });
    await w.type('right', 'down', { text: 'zai' }, 'enter', 'enter', 'right', 'right', 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', 'key', 'rm', 'zai'] }]);
    await w.type('escape', 'escape', 'escape', 'escape');
    expect(w.ends).toEqual([{ type: 'exit', code: 0 }]);
  });
});

describe('the commands the workspace runs', () => {
  it('key set --stdin reads the input text the workspace hands it instead of stdin, and prints no key', async () => {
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

describe('the workspace app: Routing', () => {
  const zaiEnv = () => {
    const env = plansEnv();
    saveCatalog(env, modelsDevCatalog(ZAI_PLAN));
    return env;
  };
  const rowsToSave: Typed[] = TIER_ROWS.map(() => 'down');

  it('open Routing, pick glm-5.3 for Standard, press Save, and the recorded argv is settings --standard zai:glm-5.3', async () => {
    const w = openApp(zaiEnv());
    await w.type('right', 'right', 'down', 'enter', { text: 'glm-5.3' }, 'enter', ...rowsToSave, 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', '--standard', 'zai:glm-5.3'] }]);
  });

  it('groups the rows under ROUTING and DATA, helps with the focused row, and counts the changes not saved', async () => {
    const w = openApp(zaiEnv());
    await w.type('right', 'right', 'down', 'down', 'down', 'enter', { text: 'strict' }, 'enter');
    const frame = w.app.lastFrame() ?? '';
    expect(frame).toMatch(/ROUTING ─+\n +Standard +glm-5\.4 · Z\.AI Coding Plan +▾\n +Frontier[^\n]*\n +▸ Sensitivity +strict +▾ +changed\n +DATA ─+\n +\[ \] Improve AI model/);
    expect(frame).toContain('Sensitivity: how soon a task moves up to Frontier, and how long it stays there.');
    expect(frame).toMatch(/\[ Save \] +\[ Discard \] +1 change not saved/);
    await w.type({ text: '\u0013' });
    expect(w.ran).toEqual([{ argv: ['settings', '--sensitivity', 'strict'] }]);
  });

  it('Save and Discard record nothing until a row changes, and Discard records no command', async () => {
    const w = openApp(zaiEnv());
    await w.type('right', 'right', 'down', ...rowsToSave, 'enter', 'right', 'enter');
    await w.type('up', 'up', 'enter', { text: 'strict' }, 'enter', 'down', 'down', 'down', 'right', 'enter');
    expect(w.ran).toEqual([]);
  });

  it('leaving with changes asks first, and Leave without saving records nothing', async () => {
    const w = openApp(zaiEnv());
    await w.type('right', 'right', 'down', 'down', 'down', 'enter', { text: 'strict' }, 'enter', 'escape', 'escape');
    expect(w.ends).toEqual([]);
    await w.type('right', 'enter', 'escape');
    expect(w.ends).toEqual([{ type: 'exit', code: 0 }]);
    expect(w.ran).toEqual([]);
  });
});

describe('the workspace app: Phantom AI scopes in Routing', () => {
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

  it('draws the three names over the list, and → moves the list to the free models', async () => {
    const w = openApp(phantomEnv());
    await w.type('right', 'right', 'down', 'enter');
    await settle();
    const all = w.app.lastFrame() ?? '';
    expect(all).toMatch(/phantom +phantom:free +phantom:zdr/);
    expect(all).toContain('8 models from your accounts');
    expect(all).toMatch(/type to filter +←→ scope +↑↓ move +↵ choose +esc close/);
    await w.type('right');
    const free = w.app.lastFrame() ?? '';
    expect(free).toContain('2 free models');
    expect(free).toContain('quiverai/arrow-2.5');
    expect(free).not.toContain('meta/muse-ember-1.1');
    await w.type('right');
    const zdr = w.app.lastFrame() ?? '';
    expect(zdr).toContain('2 ZDR models: the provider keeps no prompts or answers');
    expect(zdr).toContain('meta/muse-ember-1.1');
    expect(zdr).not.toContain('quiverai/arrow-2.5');
  });

  it('choosing phantom:zdr and Save records settings --standard phantom:phantom:private', async () => {
    const w = openApp(phantomEnv());
    await w.type('right', 'right', 'down', 'enter');
    await settle();
    await w.type('right', 'right', 'enter', ...TIER_ROWS.map((): Typed => 'down'), 'enter');
    expect(w.ran).toEqual([{ argv: ['settings', '--standard', 'phantom:phantom:private'] }]);
  });
});

describe('the workspace app: keys stay off the screen', () => {
  it('no tab draws a key, from a variable or saved in phantom', async () => {
    const fromVariable = 'planted-zai-variable-placeholder-123456';
    const saved = 'planted-gateway-saved-placeholder-123456';
    const env = plansEnv({ ZAI_API_KEY: fromVariable }, { ...PLANS, accounts: { ...PLANS.accounts, gateway: { provider: 'vercel', signIn: { from: 'saved' } } } });
    writeSecret(env, savedKeyPath(env, 'gateway'), saved);
    const w = openApp(env);
    await w.type('right', 'down', 'down', 'down', 'enter', 'escape', 'escape', 'right', 'down', 'enter', 'escape', 'escape', 'right', 'right', 'down', 'down');
    const drawn = w.app.frames.join('');
    expect(drawn).not.toContain(fromVariable);
    expect(drawn).not.toContain(saved);
  });

  it('two accounts of one kind get a row each, and each runs its own command', async () => {
    const env = plansEnv({}, { ...SAVED_KEYS, accounts: { ...SAVED_KEYS.accounts, 'gateway-work': { provider: 'vercel', signIn: { from: 'saved' }, host: null } } });
    const work = openApp(env);
    await work.type('right', 'down', { text: 'gateway-work' }, 'enter', 'enter', 'right', 'right', 'enter');
    expect(work.ran).toEqual([{ argv: ['settings', 'key', 'rm', 'gateway-work'] }]);
    const plain = openApp(env);
    await plain.type('right', 'down', { text: 'gateway' }, 'enter', 'enter', 'right', 'right', 'enter');
    expect(plain.ran).toEqual([{ argv: ['settings', 'key', 'rm', 'gateway'] }]);
  });
});
