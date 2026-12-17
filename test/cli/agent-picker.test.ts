import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runPicker } from '../../src/cli/app.mts';
import { scriptedKeys } from '../helpers/scripted-keys.ts';
import { localConfigPath, writeLocalConfig, type LocalConfig } from '../../src/local/config.mts';
import { STARTER } from '../helpers/fixtures.ts';
import { unstyled } from '../../src/core/style.mts';
import { cleanDirs, cli, tenv, tmp, type Env } from '../helpers/env.ts';
import { COMMANDS } from '../../src/cli/commands.mts';
import { rememberAgentRun } from '../../src/agents/last-run.mts';
import { savePhantomSignIn } from '../../src/agents/phantom-key.mts';
import { requestLogPaths } from '../../src/local/request-log.mts';
import { VERSION } from '../../src/core/version.mts';

const PLANS: LocalConfig = {
  log: true,
  sensitivity: 'balanced',
  improveAiModel: false,
  accounts: {
    zai: { provider: 'zai-coding-plan', signIn: { from: 'env', name: 'ZAI_API_KEY' } },
    gateway: { provider: 'vercel', signIn: { from: 'saved' } },
    chatgpt: { provider: 'openai-chatgpt', signIn: { plan: 'chatgpt' } },
  },
  tiers: {
    standard: { account: 'zai', model: 'glm-5.4' },
    frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' },
  },
};

const PI_ONLY = ['pi'];
const EVERY_AGENT = ['pi', 'opencode', 'claude', 'codex'];

const withPlans = () => {
  const env = tenv({ NO_COLOR: '1' });
  writeLocalConfig(env, PLANS);
  return env;
};

type SettingsEnd = { type: 'exit' | 'agent'; code: number };

async function drive(env: Env, keys: string[], installed: string[] = PI_ONLY, code = 0, settingsEnd: SettingsEnd = { type: 'exit', code: 0 }, columns?: number) {
  const ran: string[][] = [];
  let settingsOpened = 0;
  let setupOpened = 0;
  let out = '';
  const write = (s: string) => void (out += s);
  const openSettings = async () => (settingsOpened++, settingsEnd);
  const openSetup = async () => (setupOpened++, settingsEnd);
  const exit = await runPicker(env, { write, env, keys: scriptedKeys(keys), columns }, write, async (argv) => (ran.push(argv), code), (bin) => installed.includes(bin), openSettings, openSetup);
  return { ran, out, exit, settingsOpened, setupOpened };
}

const firstScreen = (out: string) => out.split('\x1b[2J')[1].replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');

const HOUR = 3_600_000;

function seedRequests(env: Env, records: { hoursAgo: number; picked: 'standard' | 'frontier'; conversation: string; account?: string; status?: number }[]) {
  const file = requestLogPaths(env).current;
  mkdirSync(path.dirname(file), { recursive: true });
  const line = (r: (typeof records)[number], index: number) =>
    JSON.stringify({
      v: 2,
      at: new Date(Date.now() - r.hoursAgo * HOUR).toISOString(),
      id: `req_${index}`,
      run: 'run_test',
      phantom: '1.9.0',
      sensitivity: 'balanced',
      conversation: r.conversation,
      messages: 2,
      stream: true,
      picked: r.picked,
      reason: 'router:dimensions',
      account: r.account ?? 'zai',
      model: r.picked === 'frontier' ? 'gpt-6.1-sol' : 'glm-5.4',
      status: r.status ?? 200,
      outcome: (r.status ?? 200) === 200 ? 'ok' : 'upstream-error',
      ms: { decide: 1, first_byte: 100, total: 500 },
      tokens: { in: 10, out: 5 },
      signals: { messages: 2, user_turns: 1, tool_calls: 0, tool_errors_last_turn: 0, images: 0, tokens_est: 10 },
    });
  writeFileSync(file, records.map(line).join('\n') + '\n');
}

const READY: LocalConfig = { ...PLANS, tiers: { standard: PLANS.tiers.standard, frontier: { account: 'zai', model: 'glm-5.4-max' } } };

const ready = () => {
  const env = tenv({ NO_COLOR: '1', ZAI_API_KEY: 'planted-zai-placeholder', PHANTOM_API_KEY: 'sk-phantom-planted-placeholder' });
  writeLocalConfig(env, READY);
  return env;
};

describe('phantom alone: which agent?', () => {
  beforeEach(() => cleanDirs());
  afterEach(() => cleanDirs());

  it('Enter starts the agent under the cursor with its own command, in the order pi, OpenCode, Claude Code, Codex', async () => {
    expect((await drive(ready(), ['return'])).ran).toEqual([['pi']]);
    expect((await drive(ready(), ['return'], EVERY_AGENT)).ran).toEqual([['pi']]);
    expect((await drive(ready(), ['down', 'return'], EVERY_AGENT)).ran).toEqual([['opencode']]);
    expect((await drive(ready(), ['down', 'down', 'return'], EVERY_AGENT)).ran).toEqual([['claude']]);
    expect((await drive(ready(), ['down', 'down', 'down', 'return'], EVERY_AGENT)).ran).toEqual([['codex']]);
    expect((await drive(ready(), ['up', 'return'], EVERY_AGENT)).ran).toEqual([['codex']]);
    expect((await drive(ready(), ['return'], ['claude', 'codex'])).ran).toEqual([['claude']]);
  });

  it('folds the coding agents phantom only found into one line, with no row Enter could choose', async () => {
    const r = await drive(ready(), ['down', 'return'], ['pi', 'gemini', 'goose']);
    expect(r.ran).toEqual([['pi']]);
    const screen = firstScreen(r.out);
    expect(screen.replace(/\s+/g, ' ')).toContain("Also on this computer: Gemini CLI and Goose. Phantom can't start these yet.");
    expect(screen).not.toMatch(/\d {2}Gemini CLI/);
    expect(firstScreen((await drive(ready(), ['q'], ['pi', 'gemini'])).out)).toContain("Also on this computer: Gemini CLI. Phantom can't start it yet.");
    expect(firstScreen((await drive(ready(), ['q'], EVERY_AGENT)).out)).not.toContain('Also on this computer');
  });

  it('a number starts its agent at once, s opens Settings, r runs the report, ? prints the help, and q quits', async () => {
    expect((await drive(ready(), ['3'], EVERY_AGENT)).ran).toEqual([['claude']]);
    expect((await drive(ready(), ['4'], EVERY_AGENT)).ran).toEqual([['codex']]);
    expect((await drive(ready(), ['9'], EVERY_AGENT)).ran).toEqual([]);
    const settings = await drive(ready(), ['s', 'q'], EVERY_AGENT);
    expect(settings.settingsOpened).toBe(1);
    expect(settings.ran).toEqual([]);
    expect((await drive(ready(), ['r', 'return', 'q'], EVERY_AGENT)).ran).toEqual([['report', '--since', '1d', '--table']]);
    expect((await drive(ready(), ['?', 'return', 'q'], EVERY_AGENT)).ran).toEqual([['--help']]);
    const quit = await drive(ready(), ['q', 'return'], EVERY_AGENT);
    expect(quit.exit).toBe(0);
    expect(quit.ran).toEqual([]);
  });

  it('the report and the help wait for Back, then the home screen comes back where the cursor was', async () => {
    expect((await drive(ready(), ['down', 'r', 'return', 'return'], EVERY_AGENT)).ran).toEqual([['report', '--since', '1d', '--table'], ['opencode']]);
    expect((await drive(ready(), ['r', 'escape', 'q'])).exit).toBe(0);
    expect((await drive(ready(), ['r'], PI_ONLY, 130)).exit).toBe(130);
    expect((await drive(ready(), ['?', 'return', 'return'])).ran).toEqual([['--help'], ['pi']]);
  });

  it('with no agent installed, says so, and s and r still work', async () => {
    const r = await drive(ready(), ['return', 'r', 'return', 'q'], []);
    expect(r.ran).toEqual([['report', '--since', '1d', '--table']]);
    expect(r.out).toMatch(/No coding agent phantom can start was found/);
  });

  it('returns the exit code of the agent it started', async () => {
    expect((await drive(ready(), ['return'], PI_ONLY, 7)).exit).toBe(7);
  });

  it('Settings opens the workspace, and leaving it with Esc comes back to the home screen', async () => {
    const r = await drive(ready(), ['s', 'return']);
    expect(r.settingsOpened).toBe(1);
    expect(r.ran).toEqual([['pi']]);
  });

  it('an agent started from the workspace, or Ctrl+C in it, ends the picker with its exit code', async () => {
    expect((await drive(ready(), ['s', 'return'], PI_ONLY, 0, { type: 'agent', code: 0 })).ran).toEqual([]);
    expect((await drive(ready(), ['s'], PI_ONLY, 0, { type: 'agent', code: 3 })).exit).toBe(3);
    expect((await drive(ready(), ['s'], PI_ONLY, 0, { type: 'exit', code: 130 })).exit).toBe(130);
  });

  it('with no local.json, offers Set up routing with the agents dimmed: Enter or s opens the setup wizard, and no agent starts', async () => {
    const env = tenv({ NO_COLOR: '1' });
    const r = await drive(env, ['1', 'return', 's', 'q']);
    expect(r.setupOpened).toBe(2);
    expect(r.settingsOpened).toBe(0);
    expect(r.ran).toEqual([]);
    const screen = firstScreen(r.out);
    expect(screen).toMatch(/ROUTING ─+ ! not set up/);
    expect(screen).toContain('No routing yet. Choose your accounts and a model for each tier.');
    expect(screen).toContain('▸ s  Set up routing');
    expect(screen).toMatch(/AGENTS ─+ set up routing first/);
    expect(screen).toContain('    1  pi');
    expect(screen).toContain('↵ set up  ? help  q quit');
    expect((await drive(env, ['return'], PI_ONLY, 0, { type: 'exit', code: 130 })).exit).toBe(130);
    expect(existsSync(localConfigPath(env))).toBe(false);
  });

  it('with a key saved but no tiers, still offers Set up routing, and it opens the setup wizard', async () => {
    const env = tenv({ NO_COLOR: '1' });
    writeFileSync(localConfigPath(env), JSON.stringify({ accounts: { zai: { kind: 'zai-coding-plan', key: { from: 'env', name: 'ZAI_API_KEY' } } } }));
    const r = await drive(env, ['return', 'q']);
    expect(r.setupOpened).toBe(1);
    expect(r.ran).toEqual([]);
    expect(firstScreen(r.out)).toContain('▸ s  Set up routing');
  });

  it('with a local.json that does not read, names the file and the fix, and Enter or s opens settings instead of starting an agent', async () => {
    const env = tenv({ NO_COLOR: '1', PHANTOM_API_KEY: 'sk-phantom-planted-placeholder' });
    writeFileSync(localConfigPath(env), '{ not json');
    const r = await drive(env, ['return', '1', 's', 'q'], PI_ONLY, 0, undefined, 200);
    expect(r.ran).toEqual([]);
    expect(r.settingsOpened).toBe(2);
    const screen = firstScreen(r.out);
    expect(screen).toMatch(/ROUTING ─+ ! local\.json does not read/);
    expect(screen.replace(/\s+/g, ' ')).toContain(`${localConfigPath(env)} is not valid JSON. Move it aside, then run phantom settings.`);
    expect(screen).toContain('▸ s  Open settings');
    expect(screen).toMatch(/AGENTS ─+ local\.json does not read/);
    expect(screen).toContain('    1  pi');
    expect(screen).toContain('↵ open settings  r report  ? help  q quit');
    expect(screen).not.toContain('✓ ready');
  });

  it('q on the home screen quits with 0 (Esc stays open); Ctrl+C anywhere stops with 130', async () => {
    expect((await drive(ready(), ['escape', 'q'])).exit).toBe(0);
    expect((await drive(ready(), ['q'])).exit).toBe(0);
    expect((await drive(ready(), ['ctrl-c'])).exit).toBe(130);
    expect((await drive(tenv({ NO_COLOR: '1' }), ['ctrl-c'])).exit).toBe(130);
    expect((await drive(withPlans(), ['ctrl-c'])).exit).toBe(130);
    expect((await drive(ready(), ['return'], PI_ONLY, 130)).exit).toBe(130);
  });
});

describe('phantom alone: the home screen', () => {
  beforeEach(() => cleanDirs());
  afterEach(() => cleanDirs());

  it('draws the routing block, the agents and the key line in order, each tier as model · account, never a key', async () => {
    const env = { ...ready(), PHANTOM_STATE_DIR: ready().PHANTOM_STATE_DIR };
    const screen = firstScreen((await drive(env, ['q'], EVERY_AGENT)).out);
    const order = ['phantom', 'Routes your coding agents to your own accounts.', 'ROUTING', '✓ ready', 'AGENTS', '▸ 1  pi', '2  OpenCode', '3  Claude Code', '4  Codex', '↑↓ move  ↵ start  1-4 start  s settings  r report  ? help  q quit'];
    const at = order.map((text) => screen.indexOf(text));
    expect(at).not.toContain(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(screen).toMatch(/Standard {3}glm-5\.4 · Z\.AI Coding Plan +most steps/);
    expect(screen).toMatch(/Frontier {3}glm-5\.4-max · Z\.AI Coding Plan +hard steps and retries/);
    expect(screen).not.toContain('planted-zai-placeholder');
    expect(screen).not.toContain('Settings  ');
    expect(screen).not.toContain('routed by phantom');
  });

  it('a problem goes under the tier it breaks, with what it means, and k runs the command that fixes the first one; with no key, no agent is offered', async () => {
    const env = { ...withPlans(), PHANTOM_API_KEY: 'sk-phantom-planted-placeholder' };
    const r = await drive(env, ['return', '1', 'k', 'q'], EVERY_AGENT);
    expect(r.ran).toEqual([['settings', 'key', 'set', 'zai']]);
    const screen = firstScreen(r.out);
    expect(screen).toMatch(/ROUTING ─+ ! 2 problems/);
    expect(screen).toMatch(/Standard {3}glm-5\.4 · Z\.AI Coding Plan +✗ no key found\n {13}Agents can't start until it has a key\. Press k to paste one\.\n {2}Frontier/);
    expect(screen).toMatch(/Frontier {3}gpt-6\.1-sol · ChatGPT plan +✗ not signed in\n {13}Frontier steps fail until you sign in\. Press s for settings\.\n/);
    expect(screen).toMatch(/AGENTS ─+ add a key first/);
    expect(screen).toContain('    1  pi');
    expect(screen).not.toContain('▸ 1');
    expect(screen).toContain('k add Z.AI Coding Plan key  s settings  r report  q quit');
  });

  it('a fix that fails waits for Back so its error can be read; one that works goes straight back to the home screen', async () => {
    expect((await drive(withPlans(), ['k', 'k'], PI_ONLY, 1)).ran).toEqual([['settings', 'key', 'set', 'zai']]);
    expect((await drive(withPlans(), ['k', 'return', 'k'], PI_ONLY, 1)).ran).toEqual([['settings', 'key', 'set', 'zai'], ['settings', 'key', 'set', 'zai']]);
    expect((await drive(withPlans(), ['k', 'k'], PI_ONLY, 0)).ran).toEqual([['settings', 'key', 'set', 'zai'], ['settings', 'key', 'set', 'zai']]);
  });

  it('with no Phantom key, says every step goes to Frontier on a line of its own, and k signs in while Enter still starts', async () => {
    const env = tenv({ NO_COLOR: '1', ZAI_API_KEY: 'planted-zai-placeholder' });
    writeLocalConfig(env, READY);
    const r = await drive(env, ['k', 'return']);
    expect(r.ran).toEqual([['login'], ['pi']]);
    const screen = firstScreen(r.out);
    expect(screen).toMatch(/ROUTING ─+ ! 1 problem\n/);
    expect(screen).not.toContain('✓ ready');
    expect(screen).toMatch(/Standard {3}glm-5\.4 · Z\.AI Coding Plan +✓\n/);
    expect(screen).toMatch(/Phantom AI ✗ not signed in\n {13}Every step goes to Frontier until you sign in\. Press k to sign in\.\n/);
    expect(screen).toContain('k sign in to Phantom AI  ↵ start  s settings  r report  q quit');
  });

  it('signing in fixes a ChatGPT plan or Phantom AI account, and the ready tier shows ✓', async () => {
    const env = tenv({ NO_COLOR: '1', ZAI_API_KEY: 'planted-zai-placeholder', PHANTOM_API_KEY: 'sk-phantom-planted-placeholder' });
    writeLocalConfig(env, PLANS);
    const chatgpt = await drive(env, ['k', 'q']);
    expect(chatgpt.ran).toEqual([['settings', 'chatgpt', 'login']]);
    const screen = firstScreen(chatgpt.out);
    expect(screen).toMatch(/ROUTING ─+ ! 1 problem\n/);
    expect(screen).toMatch(/Standard {3}glm-5\.4 · Z\.AI Coding Plan +✓\n/);
    expect(screen).toContain('Frontier steps fail until you sign in. Press k to sign in.');
    const phantom = tenv({ NO_COLOR: '1', ZAI_API_KEY: 'planted-zai-placeholder', PHANTOM_API_KEY: 'sk-phantom-planted-placeholder' });
    writeLocalConfig(phantom, { ...PLANS, accounts: { ...PLANS.accounts, phantom: { provider: 'phantom', signIn: { plan: 'phantom' } } }, tiers: { ...PLANS.tiers, frontier: { account: 'phantom', model: 'phantom:free' } } });
    expect((await drive(phantom, ['k', 'q'])).ran).toEqual([['login']]);
  });

  it('names an account whose last request was refused its key, until local.json is saved again or a request goes through', async () => {
    const env = ready();
    seedRequests(env, [
      { hoursAgo: 2, picked: 'standard', conversation: 'a' },
      { hoursAgo: 1, picked: 'frontier', conversation: 'a', status: 401 },
    ]);
    utimesSync(localConfigPath(env), new Date(Date.now() - 3 * HOUR), new Date(Date.now() - 3 * HOUR));
    const refused = await drive(env, ['k', 'q']);
    expect(refused.ran).toEqual([['settings', 'key', 'set', 'zai']]);
    const screen = firstScreen(refused.out);
    expect(screen).toMatch(/Standard {3}glm-5\.4 · Z\.AI Coding Plan +✗ refused its key at \d\d:\d\d\n {13}Standard and Frontier steps fail until it has a new key\. Press k to\n {13}paste one\.\n {2}Frontier/);
    expect(screen).toContain('k new Z.AI Coding Plan key');
    utimesSync(localConfigPath(env), new Date(), new Date());
    expect(firstScreen((await drive(env, ['q'])).out)).toMatch(/ROUTING ─+ ✓ ready/);
    utimesSync(localConfigPath(env), new Date(Date.now() - 3 * HOUR), new Date(Date.now() - 3 * HOUR));
    seedRequests(env, [
      { hoursAgo: 1, picked: 'frontier', conversation: 'a', status: 401 },
      { hoursAgo: 0.5, picked: 'standard', conversation: 'a' },
    ]);
    expect(firstScreen((await drive(env, ['q'])).out)).toMatch(/ROUTING ─+ ✓ ready/);
  });

  it('24 hours counts requests and those moved up to Frontier the way phantom report --since 1d does, and is left out with no requests', async () => {
    const env = ready();
    seedRequests(env, [
      { hoursAgo: 3, picked: 'standard', conversation: 'moved' },
      { hoursAgo: 2, picked: 'frontier', conversation: 'moved' },
      { hoursAgo: 2, picked: 'frontier', conversation: 'hard-from-start' },
      ...Array.from({ length: 7 }, (_, i) => ({ hoursAgo: 1, picked: 'standard' as const, conversation: `routine-${i}` })),
      ...Array.from({ length: 5 }, (_, i) => ({ hoursAgo: 30, picked: 'frontier' as const, conversation: `old-${i}` })),
    ]);
    const screen = firstScreen((await drive(env, ['q'])).out);
    expect(screen).toMatch(/24 hours {3}10 requests · 2 moved up to Frontier/);
    const report = JSON.parse((await cli(['report', '--since', '1d', '--json'], env)).out);
    expect([report.requests, report.tiers.frontier]).toEqual([10, 2]);
    expect(firstScreen((await drive(ready(), ['q'])).out)).not.toContain('24 hours');
  });

  it('puts the agent started last first, under the cursor, with when; with no history, or that agent missing, keeps the usual order', async () => {
    const env = ready();
    rememberAgentRun(env, 'claude', new Date(Date.now() - 2 * HOUR - 60_000));
    const r = await drive(env, ['return'], EVERY_AGENT);
    expect(r.ran).toEqual([['claude']]);
    const screen = firstScreen(r.out);
    expect(screen).toMatch(/▸ 1 {2}Claude Code\s+last used 2h ago/);
    expect(screen.indexOf('Claude Code')).toBeLessThan(screen.indexOf('2  pi'));
    expect((await drive(env, ['1'], EVERY_AGENT)).ran).toEqual([['claude']]);
    expect((await drive(env, ['return'], ['pi', 'codex'])).ran).toEqual([['pi']]);
    expect((await drive(env, ['return'], ['pi', 'codex'])).out).not.toContain('last used');
    expect((await drive(ready(), ['return'], EVERY_AGENT)).ran).toEqual([['pi']]);
  });

  it('says the version and where the Phantom key comes from', async () => {
    expect(firstScreen((await drive(withPlans(), ['q'])).out)).toContain(`v${VERSION} · Phantom AI not signed in`);
    const fromEnv = firstScreen((await drive({ ...withPlans(), PHANTOM_API_KEY: 'sk-phantom-planted-placeholder' }, ['q'])).out);
    expect(fromEnv).toContain(`v${VERSION} · Phantom AI key from PHANTOM_API_KEY`);
    expect(fromEnv).not.toContain('sk-phantom-planted-placeholder');
    const env = { ...withPlans(), PHANTOM_KEYCHAIN: '0' };
    savePhantomSignIn(env, 'sk-phantom-planted-placeholder', env.PHANTOM_BASE_URL);
    const screen = firstScreen((await drive(env, ['q'])).out);
    expect(screen).toContain(`v${VERSION} · Phantom AI signed in`);
    expect(screen).not.toContain('sk-phantom-planted-placeholder');
  });

  it('draws the wordmark only in colour, with the tagline below it', async () => {
    const env = { ...ready(), NO_COLOR: undefined, FORCE_COLOR: '1' };
    const screen = unstyled(firstScreen((await drive(env, ['q'])).out));
    expect(screen).toContain('██████');
    expect(screen).toContain('Routes your coding agents');
    expect(firstScreen((await drive(ready(), ['q'])).out)).not.toContain('██████');
  });

  it('fits 60 and 80 columns, shortening a long model id from the middle, and keeps every row', async () => {
    const env = tenv({ NO_COLOR: '1', AI_GATEWAY_API_KEY: 'planted-gateway-placeholder', PHANTOM_API_KEY: 'sk-phantom-planted-placeholder' });
    writeLocalConfig(env, STARTER);
    seedRequests(env, [{ hoursAgo: 1, picked: 'standard', conversation: 'a', account: 'gateway' }]);
    rememberAgentRun(env, 'codex', new Date());
    for (const columns of [60, 80]) {
      const screen = firstScreen((await drive(env, ['q'], [...EVERY_AGENT, 'gemini', 'copilot'], 0, { type: 'exit', code: 0 }, columns)).out);
      for (const line of screen.split('\n')) expect([...line].length, line).toBeLessThanOrEqual(columns);
      for (const text of ['▸ 1  Codex', 'last used just now', '2  pi', 'GitHub Copilot', '24 hours', 'q quit', 'Vercel AI Gateway']) expect(screen).toContain(text);
      expect(screen).toMatch(columns === 60 ? /deeps[^ ]*…[^ ]*1017 · Vercel AI Gateway/ : /deepseek\/deepseek-v4\.1-flash-1017 · Vercel AI Gateway/);
    }
    const wide = firstScreen((await drive(env, ['q'], PI_ONLY, 0, { type: 'exit', code: 0 }, 100)).out);
    expect(wide).toContain('deepseek/deepseek-v4.1-flash-1017 · Vercel AI Gateway');
  });
});

describe('phantom alone, without a terminal', () => {
  beforeEach(() => cleanDirs());
  afterEach(() => cleanDirs());

  it('prints the way in: pi, opencode, claude, codex, settings and report, each a command the CLI has', async () => {
    const bin = tmp('phantom-picker-bin-');
    for (const name of ['pi', 'opencode', 'claude', 'codex']) {
      writeFileSync(path.join(bin, name), '#!/bin/sh\n');
      chmodSync(path.join(bin, name), 0o755);
    }
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    try {
      const r = await cli([], tenv());
      expect(r.code).toBe(0);
      const named = new Set([...r.out.matchAll(/\bphantom ([a-z]+)/g)].map((m) => m[1]));
      expect([...named].sort()).toEqual(['claude', 'codex', 'opencode', 'pi', 'report', 'settings']);
      const names = COMMANDS.map((c) => c.name);
      for (const word of named) expect(names).toContain(word);
    } finally {
      process.env.PATH = previousPath;
    }
  });
});
