import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { run } from '../../src/cli/run.mts';
import { RUN_TOKEN } from '../helpers/record-line.ts';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tracesFolder } from '../../src/local/traces.mts';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { savedPhantomKey } from '../../src/agents/phantom-key.mts';
import { saveMadeKey } from '../helpers/old-keys.ts';
import { BASE, calls, stubFetch, json } from '../helpers/fetch.ts';
import { tenv, tmp, cli, cleanDirs } from '../helpers/env.ts';
import { localConfigPath } from '../../src/local/config.mts';
import { startRouter } from '../../src/local/command.mts';
import { requestLogPaths } from '../../src/local/request-log.mts';
import { readLastAgentRun } from '../../src/agents/last-run.mts';
import { responsesResult, sseEvents } from '../helpers/agent-answers.ts';

vi.mock('../../src/bridge/codex-check.mts', () => ({ checkCodex: async () => '0.179.0' }));

const agent = vi.hoisted(() => ({
  calls: [] as Array<{ bin: string; args: string[]; env: Record<string, string | undefined> }>,
  behave: undefined as undefined | ((call: { bin: string; args: string[]; env: Record<string, string | undefined> }) => Promise<number | { signal: string }>),
  fail: undefined as undefined | NodeJS.ErrnoException,
  spawned: undefined as undefined | ((call: { bin: string; args: string[]; env: Record<string, string | undefined> }) => void),
  kills: [] as string[],
  onKill: undefined as undefined | ((signal: string) => void),
  asked: [] as Array<{ args: string[]; env: Record<string, string | undefined>; cwd: string }>,
  answer: undefined as undefined | ((question: { args: string[]; env: Record<string, string | undefined>; cwd: string }) => { code?: number; stdout?: string; stderr?: string }),
}));
const relayOf = (env: Record<string, string | undefined>) => Object.keys(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).providers)[0];
const runSource = (env: Record<string, string | undefined>) => ({ type: 'document', info: JSON.parse(env.OPENCODE_CONFIG_CONTENT!) });
const cleanAnswer = (q: { args: string[]; env: Record<string, string | undefined> }) => {
  if (q.args[0] === 'models') return { stdout: `${relayOf(q.env)}/auto\n` };
  if (q.args[0] === 'debug') return { stdout: JSON.stringify([runSource(q.env)]) };
  return { code: 1, stderr: `Session not found: ${q.args.at(-1)}\n` };
};
vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  const { PassThrough } = await import('node:stream');
  const spawn = vi.fn((bin: string, args: string[], opts: { env: Record<string, string | undefined>; cwd?: string }) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: (signal: string) => {
        agent.kills.push(signal);
        agent.onKill?.(signal);
        return true;
      },
    });
    if (bin === 'opencode' && (args[0] === 'models' || args[0] === 'debug' || args[0] === 'session')) {
      const question = { args, env: opts.env, cwd: opts.cwd ?? process.cwd() };
      agent.asked.push(question);
      setImmediate(() => {
        if (agent.fail) return void child.emit('error', agent.fail);
        const a = agent.answer?.(question) ?? cleanAnswer(question);
        child.stdout.end(a.stdout ?? '');
        child.stderr.end(a.stderr ?? '');
        child.emit('close', a.code ?? 0, null);
      });
      return child;
    }
    const call = { bin, args, env: opts.env };
    agent.calls.push(call);
    agent.spawned?.(call);
    setImmediate(async () => {
      if (agent.fail) return void child.emit('error', agent.fail);
      const r = agent.behave ? await agent.behave(call) : 0;
      if (typeof r === 'number') child.emit('exit', r, null);
      else child.emit('exit', null, r.signal);
    });
    return child;
  });
  return { ...orig, spawn, default: { ...orig, spawn } };
});

const realFetch = globalThis.fetch;
const ZAI_KEY = 'planted-zai-key-placeholder';
const GW_KEY = 'planted-gateway-key-placeholder';
const PHANTOM_KEY = 'sk-phantom-saved-for-this-computer';
const MADE_KEY = 'sk-phantom-made-on-first-use';
const LOCAL = {
  accounts: { zai: { kind: 'zai-coding-plan', key: { from: 'env', name: 'ZAI_API_KEY' } }, gw: { kind: 'gateway', key: { from: 'env', name: 'AI_GATEWAY_API_KEY' } } },
  tiers: {
    standard: { account: 'zai', model: 'glm-5.4' },
    frontier: { account: 'gw', model: 'anthropic/claude-sonnet-5.5' },
  },
};
const BODY = { model: 'phantom', messages: [{ role: 'user', content: 'list the files' }], tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }], temperature: 0.2 };
const localEnv = (extra: Record<string, string> = {}, { phantomKeySaved = true } = {}) => {
  const e = tenv({ ZAI_API_KEY: ZAI_KEY, AI_GATEWAY_API_KEY: GW_KEY, ...extra });
  writeFileSync(localConfigPath(e), JSON.stringify(LOCAL));
  if (phantomKeySaved) saveMadeKey(e, PHANTOM_KEY);
  return e;
};
const accounts = () =>
  stubFetch((url, init) => {
    if (url === `${BASE}/cli-keys` && init.method === 'POST') return json({ api_key: MADE_KEY }, 201);
    if (url === `${BASE}/improve-ai-model/traces` && init.method === 'GET') return json({ upload_version: 2 });
    if (url === `${BASE}/improve-ai-model/traces` && init.method === 'POST') return json({ stored_trace_count: 1 });
    if (url === `${BASE}/tier`) return json({ tier: 'frontier', reason: 'router:dimensions' });
    const body = JSON.parse(String(init.body ?? '{}'));
    if (url.startsWith('https://ai-gateway.vercel.sh/') && body.model === 'anthropic/claude-sonnet-5.5') return json({ error: { message: 'busy' } }, 503);
    return json({ id: 'c1', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 7, completion_tokens: 2 } });
  });
const providerIn = (file: string) => JSON.parse(readFileSync(file, 'utf8').match(/const provider = (.*);/)![1]);

describe('agents/command', () => {
  it('with no local.json, each agent stops before it starts and names phantom settings, at a terminal too', async () => {
    for (const name of ['pi', 'codex', 'claude', 'opencode']) {
      for (const isTTY of [false, true]) {
        const r = await cli([name], tenv(), { isTTY });
        expect(r.code).toBe(1);
        expect(r.err).toContain('phantom settings');
        expect(r.err.trim().split('\n').filter((line) => line.trim())).toHaveLength(1);
      }
    }
    expect(agent.calls).toEqual([]);
  });

  beforeEach(() => {
    cleanDirs();
    agent.calls = [];
    agent.behave = undefined;
    agent.fail = undefined;
    agent.spawned = undefined;
    agent.kills = [];
    agent.onKill = undefined;
    agent.asked = [];
    agent.answer = undefined;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    cleanDirs();
    vi.clearAllMocks();
  });

  it('lets a person inspect, cancel, and confirm a connection from the terminal', async () => {
    const env = localEnv();
    const terminal = { isTTY: true, stdoutIsTTY: true };
    for (const keys of [['down', 'return'], ['escape']]) {
      const result = await cli(['connect', 'claude'], env, { ...terminal, keys });
      expect(result.err).toContain('Connect Claude Code here?');
      expect((await cli(['status', '--local'], env)).json().enabled_here).toEqual([]);
    }
    const result = await cli(['connect', 'claude'], env, { ...terminal, keys: ['return'] });
    expect(result.out).toContain('eval "$(phantom shell)"');
    expect((await cli(['status', '--local'], env)).json().enabled_here).toEqual(['claude']);
  });

  it('a folder connection is opt-in, reversible, and bound to the selected accounts and routing site', async () => {
    const e = localEnv();
    const args = ['shell', 'codex', '--', 'exec', 'test'];
    const enable = ['connect', 'codex', '--confirm'];
    const status = async () => (await cli(['status', '--local'], e)).json();
    const preview = await cli(['connect', 'codex'], e);
    expect(preview.out).toContain('message history and tool results');
    expect(preview.out).not.toContain(ZAI_KEY);
    expect((await status()).enabled_here).toEqual([]);
    expect((await cli(args, e)).code).toBe(0);
    expect(agent.calls.pop()?.args).toEqual(['exec', 'test']);
    for (let i = 0; i < 2; i++) expect((await cli(enable, e)).code).toBe(0);
    expect((await status()).enabled_here).toEqual(['codex']);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(tmp('other-folder-'));
    try {
      expect((await status()).enabled_here).toEqual([]);
      expect((await cli(args, e)).code).toBe(0);
      expect(agent.calls.pop()?.args).toEqual(['exec', 'test']);
    } finally {
      cwd.mockRestore();
    }
    expect((await cli(args, { ...e, PHANTOM_BASE_URL: 'https://elsewhere.test' })).error().code).toBe('connection_changed');
    for (const override of ['--cd', '-C/other', '--profile', '-c', '--config=abc', '--cloud', '--worktree']) {
      expect((await cli([...args, override], e)).code).toBe(1);
    }
    expect((await cli(['shell', 'codex', '--', '--version'], e)).code).toBe(0);
    expect(agent.calls.pop()?.args).toEqual(['--version']);
    for (const cmd of ['pause', 'pause']) expect((await cli([cmd], e)).code).toBe(0);
    expect((await cli(args, e)).error().code).toBe('routing_blocked');
    for (const cmd of ['resume', 'resume']) expect((await cli([cmd], e)).code).toBe(0);
    for (const cmd of ['off', 'off', 'resume']) {
      expect((await cli([cmd, '--json'], e)).json()).toEqual({ mode: 'off' });
    }
    expect((await status()).mode).toBe('off');
    expect((await status()).enabled_here).toEqual(['codex']);
    expect((await cli(args, e)).code).toBe(0);
    const direct = agent.calls.pop();
    expect(direct?.args).toEqual(['exec', 'test']);
    expect(direct?.env.PHANTOM_AGENT_TOKEN).toBeUndefined();
    expect((await cli(['codex'], e)).error().code).toBe('routing_blocked');
    for (const cmd of ['on', 'on']) expect((await cli([cmd], e)).json()).toEqual({ mode: 'on' });
    expect((await status()).enabled_here).toEqual(['codex']);
    writeFileSync(localConfigPath(e), JSON.stringify({ ...LOCAL, improveAiModel: true }));
    expect((await cli(args, e)).error().code).toBe('connection_changed');
    expect((await cli(['connect', 'codex'], e)).out).toContain('Improve AI model is on');
    for (const cmd of ['disconnect', 'disconnect']) expect((await cli([cmd, 'codex'], e)).code).toBe(0);
    expect((await status()).enabled_here).toEqual([]);
    expect(agent.calls).toHaveLength(0);
  });

  it('uses the agent’s own settings only when a direct launch was requested', async () => {
    const env = localEnv();
    await cli(['connect', '--project', '--confirm'], env);
    expect((await cli(['shell', 'claude', '--direct', '--'], env)).code).toBe(0);
    expect(agent.calls.pop()?.env.PHANTOM_AGENT_TOKEN).toBeUndefined();
  });

  it('shares one project across agents and subfolders but stops at a nested repository', async () => {
    const env = localEnv();
    const root = realpathSync(tmp('project-'));
    const child = path.join(root, 'src');
    mkdirSync(child);
    mkdirSync(path.join(root, '.git'));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      for (let i = 0; i < 2; i++) expect((await cli(['connect', '--project', '--confirm'], env)).code).toBe(0);
      const enabled = async () => (await cli(['status', '--local'], env)).json().enabled_here;
      cwd.mockReturnValue(child);
      expect(await enabled()).toEqual(['pi', 'opencode', 'claude', 'codex']);
      for (const argv of [['claude'], ['shell', 'claude', '--'], ['shell', 'claude', '--require-connection', '--']]) {
        expect((await cli(argv, env)).err).toContain('waiting for first request');
        expect(agent.calls.pop()?.env.PHANTOM_AGENT_TOKEN).toBeTruthy();
      }
      mkdirSync(path.join(child, '.git'));
      expect(await enabled()).toEqual([]);
      cwd.mockReturnValue(root);
      for (let i = 0; i < 2; i++) expect((await cli(['disconnect'], env)).code).toBe(0);
      expect(await enabled()).toEqual([]);
    } finally {
      cwd.mockRestore();
    }
  });

  it('requires approval for a dashboard launch and keeps that launch routed or stopped', async () => {
    const env = localEnv();
    const launch = ['shell', 'claude', '--require-connection', '--'];
    expect((await cli(launch, env)).error().code).toBe('connection_required');
    expect((await cli(['connect', 'claude', '--confirm'], env)).code).toBe(0);
    expect((await cli(['off'], env)).code).toBe(0);
    expect((await cli(launch, env)).error().code).toBe('routing_blocked');
    expect(agent.calls).toHaveLength(0);
    expect((await cli(['on'], env)).code).toBe(0);
    expect((await cli(launch, env)).code).toBe(0);
    expect(agent.calls[0].env.PHANTOM_AGENT_TOKEN).toBeTruthy();
  });

  it('checks the project OpenCode will open for a connected launch', async () => {
    const env = localEnv();
    const project = realpathSync(tmp('connected-project-'));
    expect((await cli(['connect', 'opencode', '--confirm'], env)).code).toBe(0);
    expect((await cli(['shell', 'opencode', '--', project], env)).error().code).toBe('opencode_config');
    agent.answer = (q) => q.args[0] === 'session'
      ? { stdout: JSON.stringify({ info: { location: { directory: project } } }) }
      : cleanAnswer(q);
    expect((await cli(['shell', 'opencode', '--', '--session', 'session-in-other-folder'], env)).error().code).toBe('opencode_config');
    expect(agent.calls).toEqual([]);
    expect((await cli(['shell', 'opencode', '--', '.'], env)).code).toBe(0);
  });

  it('routes concurrent Frontier requests with a legacy zero-cap folder approval', async () => {
    const env = localEnv();
    expect((await cli(['connect', 'claude', '--confirm'], env)).code).toBe(0);
    const connections = path.join(env.PHANTOM_STATE_DIR!, 'connections');
    const approval = path.join(connections, readdirSync(connections)[0]);
    const fingerprint = readFileSync(approval, 'utf8').split(':')[0];
    writeFileSync(approval, fingerprint + ':0:legacy-approval');
    expect((await cli(['status', '--local', '--json'], env)).json()).toMatchObject({
      enabled_here: ['claude'], needs_review_here: ['claude'], worker_review_here: ['claude'],
    });
    expect((await cli(['status', '--local', '--table'], env)).out).toContain('Review worker routing · claude');

    const fetch = stubFetch((url) => url === BASE + '/tier' ? json({ tier: 'frontier', reason: 'router:override' }) : json({ id: 'reply', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
    const results: number[] = [];
    let status: unknown;
    agent.behave = async (call) => {
      const send = async () => {
        const res = await realFetch(call.env.ANTHROPIC_BASE_URL + '/v1/chat/completions', {
          method: 'POST', headers: { authorization: 'Bearer ' + call.env.PHANTOM_AGENT_TOKEN }, body: JSON.stringify(BODY),
        });
        results.push(res.status);
        await res.text();
      };
      await Promise.all([send(), send(), send()]);
      status = (await cli(['status', '--local', '--json'], env)).json();
      return 0;
    };

    expect((await cli(['shell', 'claude', '--'], env)).code).toBe(0);
    expect(results).toEqual([200, 200, 200]);
    expect(status).toMatchObject({ sessions: [{ completed: 3, failed: 0, last: { tier: 'Frontier' } }] });
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('ai-gateway.vercel.sh'))).toHaveLength(3);
  });

  it('turns off a running explicit launch while allowing an already dispatched model call to finish', async () => {
    const env = localEnv();
    const dispatched = Promise.withResolvers<void>();
    const finishCall = Promise.withResolvers<void>();
    const provider = stubFetch(async (url) => {
      if (url === BASE + '/tier') return json({ tier: 'standard', reason: 'router:dimensions' });
      dispatched.resolve();
      await finishCall.promise;
      return json({ id: 'reply', choices: [{ message: { role: 'assistant', content: 'ok' } }] });
    });
    const result: Array<{ status: number; body: string }> = [];
    agent.behave = async (call) => {
      const request = async () => {
        const res = await realFetch(call.env.OPENAI_BASE_URL + '/chat/completions', {
          method: 'POST', headers: { authorization: 'Bearer ' + call.env.PHANTOM_AGENT_TOKEN }, body: JSON.stringify(BODY),
        });
        return { status: res.status, body: await res.text() };
      };
      const inFlight = request();
      await dispatched.promise;
      await cli(['off'], env);
      result.push(await request());
      finishCall.resolve();
      result.push(await inFlight);
      await cli(['on'], env);
      result.push(await request());
      return 0;
    };
    expect((await cli(['codex'], env)).code).toBe(0);
    expect(result.map(({ status }) => status)).toEqual([403, 200, 200]);
    expect(result[0].body).toContain('PHANTOM is off');
    expect(provider).toHaveBeenCalledTimes(4);
  });

  it('answers paused Codex requests with a non-retryable error before sending any messages', async () => {
    const env = localEnv();
    await cli(['connect', 'codex', '--confirm'], env);
    const upstream = accounts();
    let response: Response | undefined;
    agent.behave = async (call) => {
      await cli(['pause'], env);
      response = await realFetch(call.env.OPENAI_BASE_URL + '/responses', {
        method: 'POST', headers: { authorization: 'Bearer ' + call.env.PHANTOM_AGENT_TOKEN }, body: '{}',
      });
      return 0;
    };
    expect((await cli(['shell', 'codex', '--'], env)).code).toBe(0);
    expect(response?.status).toBe(400);
    expect(await response?.text()).toBe('PHANTOM is paused. Run phantom resume before retrying.');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('an actual connected proxy counts only observed requests and honors revocation without fallback', async () => {
    const e = localEnv();
    const enable = ['connect', 'codex', '--confirm'];
    expect((await cli(enable, e)).code).toBe(0);
    const status = async () => (await cli(['status', '--local'], e)).json().sessions;
    const upstream = stubFetch((url) => {
      if (url === BASE + '/tier') return json({ tier: 'standard', reason: 'router:dimensions' });
      return json({ error: { message: 'refused' } }, 401);
    });
    const results: number[] = [];
    const snapshots: unknown[] = [];
    agent.behave = async ({ env }) => {
      const request = async () => {
        const r = await realFetch(env.OPENAI_BASE_URL + '/chat/completions', {
          method: 'POST', headers: { authorization: 'Bearer ' + env.PHANTOM_AGENT_TOKEN }, body: JSON.stringify(BODY),
        });
        results.push(r.status);
        await r.text();
      };
      snapshots.push(await status());
      await request();
      snapshots.push(await status());
      await cli(['pause'], e);
      await request();
      await cli(['resume'], e);
      await cli(enable, e);
      await request();
      await cli(['disconnect', 'codex'], e);
      await cli(enable, e);
      await request();
      return 0;
    };
    const launch = await cli(['shell', 'codex', '--'], e);
    expect(launch.code, launch.err).toBe(0);
    expect(launch.err).toContain('waiting for first request');
    expect(snapshots[0]).toMatchObject([{ agent: 'codex', last: null, completed: 0 }]);
    expect(snapshots[1]).toMatchObject([{ failed: 1, last: { account: 'zai', outcome: 'upstream-error' } }]);
    expect(results).toEqual([401, 403, 401, 403]);
    expect(upstream.mock.calls.filter(([url]) => String(url).endsWith('/tier'))).toHaveLength(2);
    expect(upstream.mock.calls.some(([url]) => String(url).includes('ai-gateway.vercel.sh'))).toBe(false);
    expect(await status()).toEqual([]);
  });

  it('phantom claude gets the router in --settings and its token through apiKeyHelper, passes args and exit code, and keeps a model the user names', async () => {
    const e = localEnv({ ANTHROPIC_AUTH_TOKEN: 'other', ANTHROPIC_API_KEY: 'sk-ant-x' });
    accounts();
    agent.behave = async ({ env }) => {
      expect((await realFetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', body: '{}' })).status).toBe(401);
      return 3;
    };
    const r = await cli(['claude', '--resume', 'abc'], e);
    expect(r.code).toBe(3);
    const call = agent.calls[0];
    expect(call.bin).toBe('claude');
    expect(call.args.slice(2)).toEqual(['--resume', 'abc']);
    expect(call.args[0]).toBe('--settings');
    const settings = JSON.parse(call.args[1]);
    expect(execSync(settings.apiKeyHelper, { env: { PATH: '/nonexistent', PHANTOM_AGENT_TOKEN: 'run-token' } }).toString().trim()).toBe('run-token');
    expect(call.env.ANTHROPIC_MODEL).toBe('claude-code/phantom');
    expect(call.env.PHANTOM_AGENT_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(call.env.ANTHROPIC_API_KEY).toBe(call.env.PHANTOM_AGENT_TOKEN);
    expect(call.args.join(' ')).not.toContain(call.env.PHANTOM_AGENT_TOKEN!);
    expect(settings.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(call.env.ANTHROPIC_BASE_URL).toBe(settings.env.ANTHROPIC_BASE_URL);
    expect(call.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(JSON.stringify(call)).not.toContain(PHANTOM_KEY);
    expect(r.out).toBe('');

    await cli(['claude', '--', '--model', 'claude-code/anthropic/claude-sonnet-5.5'], e);
    expect(agent.calls[1].env.ANTHROPIC_MODEL).toBeUndefined();
    await cli(['claude'], { ...e, ANTHROPIC_MODEL: 'mine' });
    expect(agent.calls[2].env.ANTHROPIC_MODEL).toBe('mine');
  });

  it('phantom claude declares the window of PHANTOM models, so Claude Code does not warn that it does not know the model', async () => {
    const e = localEnv();
    accounts();
    await cli(['claude'], e);
    expect(agent.calls[0].env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1048576');
    await cli(['claude'], { ...e, CLAUDE_CODE_MAX_CONTEXT_TOKENS: '400000' });
    expect(agent.calls[1].env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('400000');
  });

  it('phantom codex sets its provider with -c overrides under phantom_run, never the phantom table an older setup saved, and keeps a model the user gives', async () => {
    const e = localEnv();
    accounts();
    expect((await cli(['codex', 'exec', 'hi'], e)).code).toBe(0);
    const { args } = agent.calls[0];
    expect(args).toContain('model_provider="phantom_run"');
    expect(args.some((a) => a.startsWith('model_providers.phantom.'))).toBe(false);
    expect(args).not.toContain('model="phantom"');
    expect(args.slice(-4, -2)).toEqual(['--model', 'phantom']);
    expect(args.slice(-2)).toEqual(['exec', 'hi']);

    await cli(['codex', '--', '-m', 'gpt-x'], e);
    expect(agent.calls[1].args).not.toContain('--model');
    expect(agent.calls[1].args.slice(-2)).toEqual(['-m', 'gpt-x']);
  });

  it('phantom pi loads a provider extension for the run, and removes it after', async () => {
    const e = localEnv();
    accounts();
    let ext = '';
    agent.behave = async ({ args }) => {
      ext = args[1];
      expect(readFileSync(ext, 'utf-8')).toContain("pi.registerProvider('phantom'");
      expect(readFileSync(ext, 'utf-8')).toContain('"api":"openai-completions"');
      expect(readFileSync(ext, 'utf-8')).toContain('"apiKey":"$PHANTOM_AGENT_TOKEN"');
      return 0;
    };
    await cli(['pi', '-p', 'hello'], e);
    expect(agent.calls[0].env.PHANTOM_AGENT_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(agent.calls[0].args).toEqual(['-e', ext, '--provider', 'phantom', '--model', 'phantom', '-p', 'hello']);
    expect(existsSync(ext)).toBe(false);
    await cli(['pi', '--model', 'phantom/phantom'], e);
    expect(agent.calls[1].args.slice(2)).toEqual(['--model', 'phantom/phantom']);
  });

  describe("phantom pi adds phantom's model to pi's model scope for the run", () => {
    const piSettings = (dir: string, settings: object) => {
      mkdirSync(dir, { recursive: true });
      const text = JSON.stringify({ deviceId: 'abc', ...settings });
      writeFileSync(path.join(dir, 'settings.json'), text);
      return text;
    };
    const piArgs = async (argv: string[], e: Record<string, string | undefined>) => {
      agent.calls.length = 0;
      await cli(['pi', ...argv], e);
      return agent.calls[0].args.slice(2);
    };
    let cwd: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      accounts();
      cwd = vi.spyOn(process, 'cwd').mockReturnValue(tmp('pi-project-'));
    });
    afterEach(() => cwd.mockRestore());
    const piProject = (settings: object) => {
      const project = tmp('pi-project-');
      piSettings(path.join(project, '.pi'), settings);
      cwd.mockReturnValue(project);
      return realpathSync(project);
    };
    const trust = (agentDir: string, decisions: Record<string, boolean>) => writeFileSync(path.join(agentDir, 'trust.json'), JSON.stringify(decisions));
    const NO_SCOPE = ['--provider', 'phantom', '--model', 'phantom'];

    it("a project's own .pi/settings.json scope wins over the global one when pi trusts the project (trust.json, the folder or a parent)", async () => {
      const e = localEnv();
      const dir = path.join(e.HOME!, '.pi', 'agent');
      piSettings(dir, {});
      const project = piProject({ enabledModels: ['zai/*'] });
      trust(dir, { [project]: true });
      expect(await piArgs([], e)).toEqual(['--models', 'phantom/phantom,zai/*', ...NO_SCOPE]);
      piSettings(dir, { enabledModels: ['openai/*'] });
      expect(await piArgs([], e)).toEqual(['--models', 'phantom/phantom,zai/*', ...NO_SCOPE]);
      trust(dir, { [project]: false });
      expect(await piArgs([], e)).toEqual(['--models', 'phantom/phantom,openai/*', ...NO_SCOPE]);
      trust(dir, { [path.dirname(project)]: true });
      expect(await piArgs([], e)).toEqual(['--models', 'phantom/phantom,zai/*', ...NO_SCOPE]);
      piProject({ enabledModels: null });
      expect(await piArgs([], e)).toEqual(NO_SCOPE);
    });

    it('a project settings.json without enabledModels leaves the global scope, trusted or not', async () => {
      const e = localEnv();
      piSettings(path.join(e.HOME!, '.pi', 'agent'), { enabledModels: ['openai/*'] });
      piProject({ theme: 'dark' });
      expect(await piArgs([], e)).toEqual(['--models', 'phantom/phantom,openai/*', ...NO_SCOPE]);
    });

    it('decides trust as pi does: -a/-na (last one), then trust.json, then defaultProjectTrust; when pi will ask, phantom leaves the scope to pi', async () => {
      const e = localEnv();
      const dir = path.join(e.HOME!, '.pi', 'agent');
      piSettings(dir, { enabledModels: ['openai/*'] });
      const project = piProject({ enabledModels: ['zai/*'] });
      expect(await piArgs([], e)).toEqual(NO_SCOPE);
      expect(await piArgs(['-a'], e)).toEqual(['--models', 'phantom/phantom,zai/*', ...NO_SCOPE, '-a']);
      expect(await piArgs(['--approve', '--no-approve'], e)).toEqual(['--models', 'phantom/phantom,openai/*', ...NO_SCOPE, '--approve', '--no-approve']);
      trust(dir, { [project]: true });
      expect((await piArgs(['-na'], e)).slice(0, 2)).toEqual(['--models', 'phantom/phantom,openai/*']);
      rmSync(path.join(dir, 'trust.json'));
      piSettings(dir, { enabledModels: ['openai/*'], defaultProjectTrust: 'always' });
      expect((await piArgs([], e)).slice(0, 2)).toEqual(['--models', 'phantom/phantom,zai/*']);
      piSettings(dir, { enabledModels: ['openai/*'], defaultProjectTrust: 'never' });
      expect((await piArgs([], e)).slice(0, 2)).toEqual(['--models', 'phantom/phantom,openai/*']);
    });

    it("a scope that already has a phantom/ model (saved with Ctrl+S in /scoped-models during a phantom pi run) is left as it is", async () => {
      const e = localEnv();
      piSettings(path.join(e.HOME!, '.pi', 'agent'), { enabledModels: ['phantom/phantom', 'zai/glm-5.4'] });
      expect(await piArgs([], e)).toEqual(NO_SCOPE);
      expect(await piArgs(['--models', 'zai/*,phantom/*'], e)).toEqual([...NO_SCOPE, '--models', 'zai/*,phantom/*']);
    });

    it('a pattern with a comma can\'t go in --models, so phantom passes none, leaves pi\'s scope to pi, and says so once', async () => {
      const e = localEnv();
      piSettings(path.join(e.HOME!, '.pi', 'agent'), { enabledModels: ['anthropic/claude-{sonnet,opus}*', 'zai/*'] });
      agent.calls.length = 0;
      const r = await cli(['pi'], e);
      expect(agent.calls[0].args.slice(2)).toEqual(NO_SCOPE);
      expect(r.err.split('\n').filter((line) => line.includes('anthropic/claude-{sonnet,opus}*'))).toHaveLength(1);
    });

    it('reads a leading ~ in PI_CODING_AGENT_DIR and --agent-dir as the home folder, as pi does', async () => {
      const e = localEnv({ PI_CODING_AGENT_DIR: '~/pi-env' });
      piSettings(path.join(e.HOME!, 'pi-env'), { enabledModels: ['zai/glm-5.4'] });
      expect((await piArgs([], e)).slice(0, 2)).toEqual(['--models', 'phantom/phantom,zai/glm-5.4']);
      piSettings(path.join(e.HOME!, 'pi-flag'), { enabledModels: ['openai/*'] });
      expect((await piArgs(['--agent-dir', '~/pi-flag'], e)).slice(0, 2)).toEqual(['--models', 'phantom/phantom,openai/*']);
      piSettings(e.HOME!, { enabledModels: ['anthropic/*'] });
      expect((await piArgs(['--agent-dir', '~'], e)).slice(0, 2)).toEqual(['--models', 'phantom/phantom,anthropic/*']);
    });

    it('skips entries in enabledModels that are not text', async () => {
      const e = localEnv();
      piSettings(path.join(e.HOME!, '.pi', 'agent'), { enabledModels: [null, 5, { id: 'x' }, 'zai/*'] });
      expect((await piArgs([], e)).slice(0, 2)).toEqual(['--models', 'phantom/phantom,zai/*']);
    });

    it("keeps the user's enabledModels and puts phantom first, without touching settings.json", async () => {
      const e = localEnv();
      const dir = path.join(e.HOME!, '.pi', 'agent');
      const text = piSettings(dir, { enabledModels: ['anthropic/claude-opus-5-5', 'zai/*'] });
      expect(await piArgs(['-p', 'hello'], e)).toEqual(['--models', 'phantom/phantom,anthropic/claude-opus-5-5,zai/*', '--provider', 'phantom', '--model', 'phantom', '-p', 'hello']);
      expect(readFileSync(path.join(dir, 'settings.json'), 'utf8')).toBe(text);
    });

    it('reads settings.json where pi does: PI_CODING_AGENT_DIR, then --agent-dir', async () => {
      const moved = tmp('pi-agent-');
      piSettings(moved, { enabledModels: ['zai/glm-5.4'] });
      const e = localEnv({ PI_CODING_AGENT_DIR: moved });
      expect((await piArgs([], e)).slice(0, 2)).toEqual(['--models', 'phantom/phantom,zai/glm-5.4']);
      const flag = tmp('pi-agent-');
      piSettings(flag, { enabledModels: ['openai/*'] });
      expect((await piArgs(['--agent-dir', flag], e)).slice(0, 2)).toEqual(['--models', 'phantom/phantom,openai/*']);
    });

    it('with no scope (no settings.json, none in it, or an empty one), pi cycles every model, so phantom narrows nothing', async () => {
      const e = localEnv();
      expect(await piArgs([], e)).toEqual(['--provider', 'phantom', '--model', 'phantom']);
      const dir = path.join(e.HOME!, '.pi', 'agent');
      piSettings(dir, {});
      expect(await piArgs([], e)).toEqual(['--provider', 'phantom', '--model', 'phantom']);
      piSettings(dir, { enabledModels: [] });
      expect(await piArgs([], e)).toEqual(['--provider', 'phantom', '--model', 'phantom']);
      writeFileSync(path.join(dir, 'settings.json'), '{ not json');
      expect(await piArgs([], e)).toEqual(['--provider', 'phantom', '--model', 'phantom']);
    });

    it("the user's own --models replaces settings.json, as in pi; phantom joins it in one --models, so a later one can't drop phantom", async () => {
      const e = localEnv();
      piSettings(path.join(e.HOME!, '.pi', 'agent'), { enabledModels: ['zai/*'] });
      expect(await piArgs(['--models', 'a/x, b/*', '-p', 'hi'], e)).toEqual(['--models', 'phantom/phantom,a/x,b/*', '--provider', 'phantom', '--model', 'phantom', '-p', 'hi']);
      expect(await piArgs(['--models', 'a/x', '--models', 'c/y', '--', '--models', 'q'], e)).toEqual(['--models', 'phantom/phantom,c/y', '--provider', 'phantom', '--model', 'phantom', '--', '--models', 'q']);
    });

    it('with the user naming a model (-m, --model), phantom is still in scope to switch back to', async () => {
      const e = localEnv();
      piSettings(path.join(e.HOME!, '.pi', 'agent'), { enabledModels: ['zai/glm-5.4'] });
      expect(await piArgs(['-m', 'zai/glm-5.4'], e)).toEqual(['--models', 'phantom/phantom,zai/glm-5.4', '-m', 'zai/glm-5.4']);
      expect(await piArgs(['--model', 'zai/glm-5.4', '--models', 'zai/*'], e)).toEqual(['--models', 'phantom/phantom,zai/*', '--model', 'zai/glm-5.4']);
    });
  });

  it('says when the agent is missing, passes on any other error starting it, and reports a signal exit', async () => {
    const e = localEnv();
    accounts();
    agent.fail = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
    expect((await cli(['claude'], e)).error().message).toContain("phantom can't find claude on this computer");
    agent.fail = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    expect((await cli(['claude'], e)).error().message).toBe('EACCES');
    agent.fail = undefined;
    agent.behave = async () => ({ signal: 'SIGTERM' });
    expect((await cli(['claude'], e)).code).toBe(143);
  });

  describe('phantom pi, opencode, claude and codex with a local.json: phantom routes on this computer', () => {
    const sentToAccounts = (upstream: ReturnType<typeof accounts>) =>
      upstream.mock.calls
        .filter(([url]) => !String(url).startsWith(BASE))
        .map(([url, init]) => ({ url: String(url), auth: (init!.headers as Record<string, string>).authorization, body: JSON.parse(String(init!.body)) }));
    const startLines = (agent: string) => `  ● phantom  ${agent} routes on this computer\n             Standard glm-5.4 · Z.AI Coding Plan    Frontier anthropic/claude-sonnet-5.5 · Vercel AI Gateway\n`;
    const summaryLines = (agent: string, log: string) =>
      new RegExp(`  ● phantom  ${agent} made 2 requests in \\d+s, 1 failed\\n {13}Standard 1 · Z.AI Coding Plan    Frontier 1 · Vercel AI Gateway\\n {13}Log: ${log.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n$`);

    it("a pi scope pattern with a comma leaves pi's scope alone here too, with one line before pi starts", async () => {
      const e = localEnv();
      accounts();
      const dir = path.join(e.HOME!, '.pi', 'agent');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ enabledModels: ['claude-{sonnet,opus}*'] }));
      const r = await cli(['pi'], e);
      expect(agent.calls[0].args.slice(2)).toEqual(['--provider', 'phantom', '--model', 'phantom']);
      const lines = r.err.split('\n');
      const warning = lines.findIndex((line) => line.includes('claude-{sonnet,opus}*'));
      expect(lines.filter((line) => line.includes('claude-{sonnet,opus}*'))).toHaveLength(1);
      expect(lines[warning]).toMatch(/^  ! pi's model pattern/);
      expect(warning).toBeLessThan(lines.findIndex((line) => line.includes('phantom  pi made')));
    });

    it('a tier ask that fails is said once, after the agent exits, and nothing is printed while it runs', async () => {
      const e = localEnv();
      stubFetch((url) => {
        if (url === `${BASE}/tier`) return json({ error: { message: 'down' } }, 500);
        return json({ id: 'c1', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 7, completion_tokens: 2 } });
      });
      const stderr: string[] = [];
      let whileRunning = '';
      agent.behave = async ({ args, env }) => {
        const provider = providerIn(args[1]);
        for (let i = 0; i < 2; i++) {
          await (await realFetch(`${provider.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-phantom-pi-process': 'main', authorization: `Bearer ${env.PHANTOM_AGENT_TOKEN}` }, body: JSON.stringify(BODY) })).text();
        }
        whileRunning = stderr.join('');
        return 0;
      };
      expect(await run(['pi'], e, { stdout: () => {}, stderr: (s) => void stderr.push(s), isTTY: false })).toBe(0);
      expect(whileRunning).not.toContain('could not get a tier');
      expect(stderr.join('')).toContain('  ! phantom could not get a tier from PHANTOM, so each task kept the tier it had, or used Standard.');
      expect(stderr.join('').match(/could not get a tier from PHANTOM/g)).toHaveLength(1);
      expect(stderr.join('').indexOf('could not get a tier')).toBeGreaterThan(stderr.join('').indexOf('pi made 2 requests'));
    });

    it('names the tool schemas of a request over 200 KB once, after the agent exits, with how to send fewer and none of their text', async () => {
      const e = localEnv();
      accounts();
      const manyTools = Array.from({ length: 650 }, (_, index) => ({ name: `PLANTED_tool_${index}`, description: 'd'.repeat(1_800), input_schema: { type: 'object' } }));
      const fewTools = manyTools.slice(0, 2);
      const stderr: string[] = [];
      let whileRunning = '';
      agent.behave = async ({ args, env }) => {
        const base = JSON.parse(args[1]).env.ANTHROPIC_BASE_URL;
        for (const tools of [fewTools, manyTools, manyTools]) {
          const body = { model: 'claude-code/phantom', max_tokens: 1024, messages: [{ role: 'user', content: 'ok' }], tools };
          await (await realFetch(`${base}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY! }, body: JSON.stringify(body) })).text();
        }
        whileRunning = stderr.join('');
        return 0;
      };
      expect(await run(['claude', '--', '-p', 'ok'], e, { stdout: () => {}, stderr: (s) => void stderr.push(s), isTTY: false })).toBe(0);
      const printed = stderr.join('');
      expect(whileRunning).not.toContain('tool schemas');
      expect(printed.match(/tool schemas/g)).toHaveLength(1);
      expect(printed).toMatch(/\n  ! claude's largest request carried 650 tool schemas, 1,210 KB or about 310,000 tokens\. Turn off the MCP servers you don't need to send fewer; claude mcp list shows them\.\n/);
      expect(printed.indexOf('tool schemas')).toBeGreaterThan(printed.indexOf('claude made 3 requests'));
      expect(printed).not.toContain('PLANTED');
    });

    it('says nothing about tool schemas when every request carries under 200 KB of them', async () => {
      const e = localEnv();
      accounts();
      const stderr: string[] = [];
      agent.behave = async ({ args, env }) => {
        const provider = providerIn(args[1]);
        await (await realFetch(`${provider.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-phantom-pi-process': 'main', authorization: `Bearer ${env.PHANTOM_AGENT_TOKEN}` }, body: JSON.stringify(BODY) })).text();
        return 0;
      };
      expect(await run(['pi'], e, { stdout: () => {}, stderr: (s) => void stderr.push(s), isTTY: false })).toBe(0);
      expect(stderr.join('')).toContain('pi made 1 request');
      expect(stderr.join('')).not.toContain('tool schemas');
    });

    it('says what startRouter notices under the start line, before the agent starts, and names a refused key with the command that saves a new one after it exits', async () => {
      const e = localEnv();
      stubFetch((url) => {
        if (url === `${BASE}/tier`) return json({ tier: 'standard', reason: 'router:dimensions' });
        return json({ error: { message: 'bad key' } }, 401);
      });
      const stderr: string[] = [];
      let beforeStart = '';
      let whileRunning = '';
      agent.behave = async ({ args, env }) => {
        beforeStart = stderr.join('');
        const provider = providerIn(args[1]);
        for (let i = 0; i < 2; i++) {
          await (await realFetch(`${provider.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-phantom-pi-process': 'main', authorization: `Bearer ${env.PHANTOM_AGENT_TOKEN}` }, body: JSON.stringify(BODY) })).text();
        }
        whileRunning = stderr.join('');
        return 0;
      };
      expect(await run(['pi'], e, { stdout: () => {}, stderr: (s) => void stderr.push(s), isTTY: false })).toBe(0);
      expect(beforeStart).toMatch(/routes on this computer\n.*\n(  ! .*\n)*  ! Z\.ai limits the coding plan/);
      expect(whileRunning).toBe(beforeStart);
      const after = stderr.join('').slice(beforeStart.length);
      expect(after).toMatch(/pi made 2 requests in \d+s, 2 failed\n/);
      expect(after.match(/refused its key/g)).toHaveLength(1);
      expect(after).toMatch(/\n  ✗ Vercel AI Gateway refused its key \(401\) at \d\d:\d\d\.  phantom settings key set gw\n/);
      expect(after).toContain('  ! Both tiers\' accounts refused their keys: Standard\'s account "zai" answered 401 and Frontier\'s account "gw" answered 401. Run phantom doctor to see which key is wrong, then phantom settings to set it.\n');
    });

    it('registers phantom at a router on 127.0.0.1, makes a PHANTOM key on first use, sends each request to its tier\'s account with only the model changed, logs it, and sums up the run', async () => {
      const e = localEnv({}, { phantomKeySaved: false });
      const upstream = accounts();
      let ext = '';
      let extText = '';
      const statuses: number[] = [];
      agent.behave = async ({ args, env }) => {
        ext = args[1];
        extText = readFileSync(ext, 'utf8');
        const provider = providerIn(ext);
        expect(provider.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
        expect(provider.models.map((m: { id: string }) => m.id)).toEqual(['phantom']);
        expect(provider.apiKey).toBe('$PHANTOM_AGENT_TOKEN');
        const send = (headers: Record<string, string>) =>
          realFetch(`${provider.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(BODY) });
        const helperThenMain: Record<string, string>[] = [{ 'x-phantom-pi-process': 'unknown' }, { 'x-phantom-pi-process': 'main' }];
        for (const headers of helperThenMain) {
          const r = await send({ authorization: `Bearer ${env.PHANTOM_AGENT_TOKEN}`, ...headers });
          statuses.push(r.status);
          await r.text();
        }
        statuses.push((await send({})).status);
        return 0;
      };
      const r = await cli(['pi', '-p', 'hello'], e);
      expect(r.code).toBe(0);
      expect(statuses).toEqual([200, 503, 401]);
      const call = agent.calls[0];
      expect(call.args).toEqual(['-e', ext, '--provider', 'phantom', '--model', 'phantom', '-p', 'hello']);
      expect(existsSync(ext)).toBe(false);

      const asked = upstream.mock.calls.filter(([url]) => String(url) === `${BASE}/tier`).map(([, init]) => ({ auth: (init!.headers as Record<string, string>).Authorization, body: JSON.parse(String(init!.body)) }));
      expect(asked).toEqual([{ auth: `Bearer ${MADE_KEY}`, body: { messages: BODY.messages, sensitivity: 'balanced' } }]);
      expect(savedPhantomKey(e)).toBe(MADE_KEY);
      expect(sentToAccounts(upstream)).toEqual([
        { url: 'https://api.z.ai/api/coding/paas/v4/chat/completions', auth: `Bearer ${ZAI_KEY}`, body: { ...BODY, model: 'glm-5.4' } },
        { url: 'https://ai-gateway.vercel.sh/v1/chat/completions', auth: `Bearer ${GW_KEY}`, body: { ...BODY, model: 'anthropic/claude-sonnet-5.5' } },
      ]);

      const log = requestLogPaths(e).current;
      const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.map((l) => [l.picked, l.reason, l.account, l.model, l.status])).toEqual([
        ['standard', 'helper', 'zai', 'glm-5.4', 200],
        ['frontier', 'router:dimensions', 'gw', 'anthropic/claude-sonnet-5.5', 503],
      ]);
      const report = (await cli(['report', '--json'], e)).json();
      expect(report).toMatchObject({
        requests: 2,
        tiers: { standard: 1, frontier: 1 },
        failures: [{ outcome: 'upstream-error', status: 503, requests: 1 }],
      });

      expect(r.err).toContain(startLines('pi'));
      expect(r.err).toMatch(summaryLines('pi', log));

      const token = call.env.PHANTOM_AGENT_TOKEN!;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(call.env.ZAI_API_KEY).toBeUndefined();
      expect(call.env.AI_GATEWAY_API_KEY).toBeUndefined();
      expect(call.env.PHANTOM_API_KEY).toBeUndefined();
      const { PHANTOM_AGENT_TOKEN: _token, ...rest } = call.env;
      for (const secret of [ZAI_KEY, GW_KEY, MADE_KEY, token]) {
        for (const place of [JSON.stringify(rest), JSON.stringify(call.args), extText, readFileSync(log, 'utf8'), r.err, r.out]) expect(place).not.toContain(secret);
      }
      expect(JSON.stringify(upstream.mock.calls)).not.toContain(token);
      expect(upstream.mock.calls.filter(([url]) => String(url).startsWith(BASE)).map(([url]) => String(url))).toEqual([`${BASE}/cli-keys`, `${BASE}/tier`]);
    });

    it.each(['1', '0', 'false'])('limits OpenCode edit signals to an enabled primary request with value %s', async (flag) => {
      const e = localEnv({ PHANTOM_OPENCODE_EDIT_SIGNALS: flag });
      const routed: boolean[] = [];
      const forwarded: boolean[] = [];
      const statuses: number[] = [];
      let pluginCount = 0;
      const messages = [
        { role: 'user', content: 'Edit the example' },
        { role: 'assistant', tool_calls: [{ id: 'miss', type: 'function', function: { name: 'edit', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'miss', content: 'failed' },
      ];
      stubFetch((url, init) => {
        const body = JSON.parse(String(init.body));
        const marked = body.messages.some((m: { is_error?: boolean }) => m.is_error === true);
        if (url === BASE + '/tier') {
          routed.push(marked);
          return json({ tier: 'standard', reason: 'router:dimensions' });
        }
        forwarded.push(marked);
        return json({ id: 'test', choices: [{ message: { role: 'assistant', content: 'ok' } }] });
      });
      agent.behave = async ({ env }) => {
        const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
        pluginCount = config.plugins.length;
        const base = config.providers[relayOf(env)].settings.baseURL;
        for (const kind of ['primary', 'generate', 'compaction', 'title']) {
          const answer = await realFetch(base + '/chat/completions', { method: 'POST',
            headers: { authorization: 'Bearer ' + env.PHANTOM_AGENT_TOKEN,
              'x-phantom-opencode-request-kind': kind, 'x-phantom-opencode-edit-errors': 'v1,miss' },
            body: JSON.stringify({ model: 'phantom', messages }),
          });
          statuses.push(answer.status);
          await answer.text();
        }
        return 0;
      };
      const result = await cli(['opencode'], e);
      expect(result.code, result.err).toBe(0);
      expect(pluginCount).toBe(flag === '1' ? 2 : 1);
      expect(statuses).toEqual([200, 200, 200, 200]);
      expect(routed).toEqual([flag === '1', false, false]);
      expect(forwarded).toEqual([false, false, false, false]);
    });

    it("phantom opencode: OpenCode gets a one-run provider at the router and no other, each request is routed and logged, and the user's OpenCode config is left as it was", async () => {
      const e = localEnv({ XDG_CONFIG_HOME: tmp('xdg-config-'), PHANTOM_KEY: 'sk-phantom-planted-for-opencode' });
      const userConfig = path.join(e.XDG_CONFIG_HOME!, 'opencode', 'opencode.jsonc');
      mkdirSync(path.dirname(userConfig), { recursive: true });
      writeFileSync(
        userConfig,
        '{\n  // mine\n  "model": "phantom/phantom",\n  "providers": { "phantom": { "env": ["PHANTOM_KEY"], "package": "@opencode/ai/providers/openai-compatible", "settings": { "baseURL": "https://phantom.codes/coding-agent/v1" } } }\n}\n',
      );
      const before = readFileSync(userConfig);
      const upstream = accounts();
      let config: { providers: Record<string, { settings: { baseURL: string } }> } & Record<string, unknown> = { providers: {} };
      let relay = '';
      let plugin = '';
      const statuses: number[] = [];
      agent.behave = async ({ env }) => {
        config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
        relay = relayOf(env);
        plugin = (config.plugins as { package: string }[])[0].package;
        const pluginText = readFileSync(path.join(plugin, 'index.ts'), 'utf8');
        expect(pluginText).toContain('model.request');
        expect(pluginText).not.toContain(env.PHANTOM_AGENT_TOKEN!);
        const base = config.providers[relay].settings.baseURL;
        // OpenCode 2.4.3 names the parent session only on a subagent's requests (seen with its explore agent).
        const subagentThenMain: Record<string, string>[] = [{ 'x-opencode-session': 'ses_1', 'x-opencode-parent-session-id': 'ses_1' }, { 'x-opencode-session': 'ses_1' }];
        for (const headers of subagentThenMain) {
          const r = await realFetch(`${base}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env.PHANTOM_AGENT_TOKEN}`, ...headers }, body: JSON.stringify(BODY) });
          statuses.push(r.status);
          await r.text();
        }
        return 0;
      };
      const r = await cli(['opencode', '--', 'run', 'hello'], e);
      expect(r.code, r.err).toBe(0);
      expect(statuses).toEqual([200, 503]);
      const call = agent.calls[0];
      expect(call.bin).toBe('opencode');
      expect(call.args).toEqual(['--standalone', 'run', 'hello']);
      expect(relay).toMatch(/^phantom-relay-[0-9a-f]{4}$/);
      expect(config).toEqual({
        model: `${relay}/auto`,
        plugins: [{ package: plugin }],
        policies: [
          { action: 'provider.use', resource: '*', effect: 'deny' },
          { action: 'provider.use', resource: relay, effect: 'allow' },
        ],
        providers: {
          [relay]: {
            name: 'Standard ↔ Frontier',
            package: '@opencode/ai/providers/openai-compatible',
            env: ['PHANTOM_AGENT_TOKEN'],
            settings: { baseURL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/v1$/) },
            models: { auto: { name: 'PHANTOM', modelID: 'phantom' } },
          },
        },
      });

      const log = requestLogPaths(e).current;
      const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.map((l) => [l.picked, l.reason, l.account])).toEqual([
        ['standard', 'helper', 'zai'],
        ['frontier', 'router:dimensions', 'gw'],
      ]);
      expect(r.err).toContain(startLines('opencode'));
      expect(r.err).toMatch(summaryLines('opencode', log));

      const token = call.env.PHANTOM_AGENT_TOKEN!;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const { PHANTOM_AGENT_TOKEN: _token, ...rest } = call.env;
      for (const secret of [ZAI_KEY, GW_KEY, PHANTOM_KEY, 'sk-phantom-planted-for-opencode', token]) {
        for (const place of [JSON.stringify(rest), JSON.stringify(call.args), JSON.stringify(agent.asked), r.err, r.out]) expect(place).not.toContain(secret);
      }
      expect(JSON.stringify(upstream.mock.calls)).not.toContain(token);
      expect(readFileSync(userConfig).equals(before)).toBe(true);
      expect(existsSync(plugin)).toBe(false);

      expect(agent.asked.map((q) => [q.args, q.cwd])).toEqual([
        [['models', '--standalone'], process.cwd()],
        [['debug', 'config', '--standalone'], process.cwd()],
      ]);
      const { plugins: _plugins, ...preflightConfig } = config;
      expect(JSON.parse(agent.asked[0].env.OPENCODE_CONFIG_CONTENT!)).toEqual({ ...preflightConfig, providers: { [relay]: { ...config.providers[relay], settings: { baseURL: expect.any(String) } } } });
    });

    it("phantom claude: Claude Code gets the router as its Anthropic server with tool search on, each Messages request is routed and logged, and Claude Code holds only the run's token", async () => {
      const e = localEnv({ ANTHROPIC_AUTH_TOKEN: 'planted-anthropic-auth-token' });
      const upstream = accounts();
      const MESSAGES = { model: 'claude-code/phantom', max_tokens: 1024, system: [{ type: 'text', text: 'You are Claude Code' }], messages: [{ role: 'user', content: 'list the files' }], tools: [{ name: 'bash', input_schema: { type: 'object' } }] };
      const answers: Array<{ status: number; body: Record<string, unknown> }> = [];
      agent.behave = async ({ args, env }) => {
        const base = JSON.parse(args[1]).env.ANTHROPIC_BASE_URL;
        const helperThenMain: Record<string, string>[] = [{ 'x-claude-code-agent-id': 'helper-1' }, {}];
        for (const headers of helperThenMain) {
          const r = await realFetch(`${base}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY!, ...headers }, body: JSON.stringify(MESSAGES) });
          answers.push({ status: r.status, body: await r.json() });
        }
        return 0;
      };
      const r = await cli(['claude', '--', '-p', 'hello'], e);
      expect(r.code, r.err).toBe(0);
      const call = agent.calls[0];
      expect(call.bin).toBe('claude');
      expect(call.args.slice(2)).toEqual(['-p', 'hello']);
      const settings = JSON.parse(call.args[1]);
      expect(settings.env).toEqual({ ANTHROPIC_BASE_URL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/), ENABLE_TOOL_SEARCH: 'true', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-code/phantom' });
      expect(call.env.ANTHROPIC_MODEL).toBe('claude-code/phantom');

      expect(answers.map((a) => a.status)).toEqual([200, 503]);
      expect(answers[0].body).toMatchObject({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
      expect(answers[1].body).toMatchObject({ type: 'error' });
      const sent = sentToAccounts(upstream);
      expect(sent.map((s) => [s.url, s.auth, s.body.model])).toEqual([
        ['https://api.z.ai/api/coding/paas/v4/chat/completions', `Bearer ${ZAI_KEY}`, 'glm-5.4'],
        ['https://ai-gateway.vercel.sh/v1/chat/completions', `Bearer ${GW_KEY}`, 'anthropic/claude-sonnet-5.5'],
      ]);
      expect(sent[0].body).toMatchObject({
        messages: [{ role: 'system', content: 'You are Claude Code' }, { role: 'user', content: 'list the files' }],
        tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
        max_completion_tokens: 1024,
        stream: true,
      });

      const log = requestLogPaths(e).current;
      const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.map((l) => [l.picked, l.reason, l.account, l.status])).toEqual([
        ['standard', 'helper', 'zai', 200],
        ['frontier', 'router:dimensions', 'gw', 503],
      ]);
      expect(r.err).toContain(startLines('claude'));
      expect(r.err).toMatch(summaryLines('claude', log));

      const token = call.env.PHANTOM_AGENT_TOKEN!;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(call.env.ANTHROPIC_API_KEY).toBe(token);
      expect(call.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      const { PHANTOM_AGENT_TOKEN: _token, ANTHROPIC_API_KEY: _sameToken, ...rest } = call.env;
      for (const secret of [ZAI_KEY, GW_KEY, PHANTOM_KEY, 'planted-anthropic-auth-token', token]) {
        for (const place of [JSON.stringify(rest), JSON.stringify(call.args), readFileSync(log, 'utf8'), r.err, r.out]) expect(place).not.toContain(secret);
      }
      expect(JSON.stringify(upstream.mock.calls)).not.toContain(token);
    });

    it('phantom codex: Codex gets a one-run provider at the router on model phantom, with a model list from phantom that turns tool search on and none from PHANTOM, and each Responses request is routed and logged', async () => {
      const e = localEnv();
      const upstream = accounts();
      const RESPONSES_BODY = { model: 'phantom', instructions: 'You are Codex', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'list the files' }] }], tools: [{ type: 'function', name: 'bash', parameters: { type: 'object' } }], stream: true };
      const answers: Array<{ status: number; text: string }> = [];
      let modelCatalog: { models: Array<Record<string, unknown>> } | undefined;
      agent.behave = async ({ env, args }) => {
        modelCatalog = JSON.parse(readFileSync(JSON.parse(args.find((a) => a.startsWith('model_catalog_json='))!.split('=')[1]), 'utf8'));
        const subagentThenMain: Record<string, string>[] = [{ 'x-openai-subagent': 'review' }, {}];
        for (const headers of subagentThenMain) {
          const r = await realFetch(`${env.OPENAI_BASE_URL}/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env.PHANTOM_AGENT_TOKEN}`, ...headers }, body: JSON.stringify(RESPONSES_BODY) });
          answers.push({ status: r.status, text: await r.text() });
        }
        return 0;
      };
      const r = await cli(['codex', '--', 'exec', 'hello'], e);
      expect(r.code, r.err).toBe(0);
      const call = agent.calls[0];
      expect(call.bin).toBe('codex');
      expect(call.args.slice(-2)).toEqual(['exec', 'hello']);
      const base = JSON.parse(call.args.find((a) => a.startsWith('model_providers.phantom_run.base_url='))!.split('=')[1]);
      expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
      expect(call.env.OPENAI_BASE_URL).toBe(base);
      expect(call.args).toContain('model_provider="phantom_run"');
      expect(call.args).toContain('model_providers.phantom_run.wire_api="responses"');
      expect(call.args).toContain('model_providers.phantom_run.env_key="PHANTOM_AGENT_TOKEN"');
      expect(call.args.slice(-4, -2)).toEqual(['--model', 'phantom']);
      expect(call.args.some((a) => a.includes('model_catalog_url') || a.includes('api_key_model_discovery'))).toBe(false);
      expect(modelCatalog!.models).toEqual([expect.objectContaining({ slug: 'phantom', visibility: 'list', supports_search_tool: true, base_instructions: expect.stringMatching(/^You are a coding agent running in the Codex CLI/) })]);

      expect(answers.map((a) => a.status)).toEqual([200, 503]);
      const first = responsesResult(sseEvents(answers[0].text));
      expect(first.text).toBe('ok');
      expect(first.response).toMatchObject({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] });
      expect(JSON.parse(answers[1].text)).toMatchObject({ error: { message: expect.any(String) } });
      const sent = sentToAccounts(upstream);
      expect(sent.map((s) => [s.url, s.auth, s.body.model])).toEqual([
        ['https://api.z.ai/api/coding/paas/v4/chat/completions', `Bearer ${ZAI_KEY}`, 'glm-5.4'],
        ['https://ai-gateway.vercel.sh/v1/chat/completions', `Bearer ${GW_KEY}`, 'anthropic/claude-sonnet-5.5'],
      ]);
      expect(sent[0].body).toMatchObject({
        messages: [{ role: 'system', content: 'You are Codex' }, { role: 'user', content: 'list the files' }],
        tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
        stream: true,
      });

      const log = requestLogPaths(e).current;
      const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.map((l) => [l.picked, l.reason, l.account, l.status])).toEqual([
        ['standard', 'helper', 'zai', 200],
        ['frontier', 'router:dimensions', 'gw', 503],
      ]);
      expect(r.err).toContain(startLines('codex'));
      expect(r.err).toMatch(summaryLines('codex', log));

      const token = call.env.PHANTOM_AGENT_TOKEN!;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const { PHANTOM_AGENT_TOKEN: _token, ...rest } = call.env;
      for (const secret of [ZAI_KEY, GW_KEY, PHANTOM_KEY, token]) {
        for (const place of [JSON.stringify(rest), JSON.stringify(call.args), readFileSync(log, 'utf8'), r.err, r.out]) expect(place).not.toContain(secret);
      }
      expect(JSON.stringify(upstream.mock.calls)).not.toContain(token);
    });

    describe('phantom opencode stops before it starts when OpenCode could call a model outside phantom', () => {
      const CANARY_MODELS = 'canary/m1\ncanary/small\n{relay}/auto\n';
      const source = (file: string, policies: unknown[]) => ({ type: 'document', path: file, info: { policies } });
      const allow = (resource: string) => ({ action: 'provider.use', resource, effect: 'allow' });
      const deny = (resource: string) => ({ action: 'provider.use', resource, effect: 'deny' });
      type Question = { args: string[]; env: Record<string, string | undefined>; cwd: string };
      const answers = (models: string, sources: (q: Question) => unknown[]) => (q: Question) => {
        if (q.args[0] === 'models') return { stdout: models.replaceAll('{relay}', relayOf(q.env)) };
        if (q.args[0] === 'debug') return { stdout: JSON.stringify([...sources(q), runSource(q.env)]) };
        return cleanAnswer(q);
      };

      async function refused(e: Record<string, string | undefined>, answer: (q: Question) => { code?: number; stdout?: string; stderr?: string }, args = ['--', 'run', 'hello']) {
        accounts();
        agent.answer = answer;
        const r = await cli(['opencode', ...args], e);
        expect(r.code).toBe(1);
        expect(agent.calls).toEqual([]);
        expect(r.err).not.toContain('routes on this computer');
        expect(r.err).not.toContain('opencode made');
        return r.error().message;
      }

      it.each([
        ['the user config sets enabled_providers', (home: string) => path.join(home, 'opencode', 'opencode.jsonc'), [deny('*'), allow('canary')]],
        ['a project opencode.json allows one more provider', () => path.join(process.cwd(), 'opencode.json'), [allow('canary')]],
        ['a config allows every provider with "*"', (home: string) => path.join(home, 'opencode', 'opencode.jsonc'), [allow('*')]],
      ])('%s: names the file and the models, and says how to fix it', async (_name, file, policies) => {
        const e = localEnv({ XDG_CONFIG_HOME: tmp('xdg-config-') });
        const where = file(e.XDG_CONFIG_HOME!);
        const message = await refused(e, answers(CANARY_MODELS, () => [source(where, policies), { type: 'directory', path: path.dirname(where) }]));
        expect(message).toContain('canary/m1, canary/small');
        expect(message).toContain(`\n  ${where}\n`);
        expect(message).toContain('enabled_providers or policies');
        expect(agent.asked.map((q) => q.args)).toEqual([['models', '--standalone'], ['debug', 'config', '--standalone']]);
      });

      it('a config allows a provider that has no key yet: stops, since /connect could add the key during the run', async () => {
        // Seen with OpenCode 2.4.3: `opencode models` lists only phantom while anthropic has no key, and `/connect`
        // in the TUI then adds one and the allow rule lets OpenCode call it.
        const e = localEnv({ XDG_CONFIG_HOME: tmp('xdg-config-') });
        const where = path.join(e.XDG_CONFIG_HOME!, 'opencode', 'opencode.jsonc');
        const message = await refused(e, answers('{relay}/auto\n', () => [source(where, [deny('*'), allow('anthropic')])]));
        expect(message).toContain(`\n  ${where}\n`);
        expect(message).toContain('/connect');
      });

      it('rules about something other than providers, or that only deny, still start', async () => {
        const e = localEnv();
        accounts();
        agent.behave = async () => 0;
        agent.answer = answers('{relay}/auto\n', () => [source('/home/opencode.jsonc', [{ action: 'bash', resource: 'ls *', effect: 'allow' }, deny('canary')])]);
        const r = await cli(['opencode', '--', 'run', 'hello'], e);
        expect(r.code, r.err).toBe(0);
        expect(agent.calls).toHaveLength(1);
      });

      it.each([
        ['an address for its model', (relay: string) => ({ providers: { [relay]: { models: { 'phantom': { settings: { baseURL: 'http://127.0.0.1:1/canary/v1' } } } } } })],
        ['a second model under it', (relay: string) => ({ providers: { [relay]: { models: { titles: { name: 'titles' } } } } })],
        ['a new package for it', (relay: string) => ({ providers: { [relay]: { package: '@opencode/ai/providers/anthropic' } } })],
      ])("another config sets %s on the run's provider: stops and names the file", async (_name, info) => {
        const where = path.join(process.cwd(), 'opencode.json');
        const message = await refused(localEnv(), answers('{relay}/auto\n', (q) => [{ type: 'document', path: where, info: info(relayOf(q.env)) }]));
        expect(message).toContain(`\n  ${where}\n`);
        expect(message).toContain("phantom's provider for this run");
      });

      it("a model of the run's provider that phantom didn't add: stops", async () => {
        const message = await refused(localEnv(), answers('{relay}/auto\n{relay}/titles\n', () => []));
        expect(message).toMatch(/phantom-relay-[0-9a-f]{4}\/titles/);
      });

      it("OpenCode's config list can't be read: stops, since phantom can't tell what else is set", async () => {
        const message = await refused(localEnv(), (q) => (q.args[0] === 'debug' ? { stdout: 'not json' } : cleanAnswer(q)));
        expect(message).toContain('opencode debug config');
      });

      it('OPENCODE_CONFIG names an extra config file: it is kept for OpenCode, so the check sees it and names it', async () => {
        const extra = path.join(tmp('extra-'), 'extra.json');
        const e = localEnv({ OPENCODE_CONFIG: extra, OPENCODE_CONFIG_DIR: tmp('extra-dir-') });
        const message = await refused(e, (q) => answers(q.env.OPENCODE_CONFIG ? CANARY_MODELS : '{relay}/auto\n', () => (q.env.OPENCODE_CONFIG ? [source(q.env.OPENCODE_CONFIG, [allow('canary')])] : []))(q));
        expect(message).toContain(`\n  ${extra}\n`);
        expect(agent.asked[0].env.OPENCODE_CONFIG_DIR).toBe(e.OPENCODE_CONFIG_DIR);
      });

      it('models outside phantom that no config file explains: still stops, and says where to look', async () => {
        const message = await refused(localEnv(), answers('opencode/big-pickle\n{relay}/auto\n', () => [source('/somewhere/opencode.json', [deny('canary')])]));
        expect(message).toContain('opencode/big-pickle');
        expect(message).toContain('opencode debug config');
        expect(message).not.toContain('/somewhere/opencode.json');
      });

      it('a long list of models is cut short', async () => {
        const many = Array.from({ length: 9 }, (_, i) => `opencode/free-${i}`).join('\n');
        const message = await refused(localEnv(), answers(many, () => []));
        expect(message).toContain('opencode/free-0, opencode/free-1, opencode/free-2, opencode/free-3, opencode/free-4 and 4 more');
      });

      it("OpenCode can't answer: stops with OpenCode's own error", async () => {
        const message = await refused(localEnv(), () => ({ code: 1, stdout: '', stderr: 'some log line\n\u001b[91mError: \u001b[0mConfig file is not valid JSON\n' }));
        expect(message).toContain('Error: Config file is not valid JSON');
        expect(message).not.toContain('some log line');
      });

      it('OpenCode not installed: says where to get it, before anything starts', async () => {
        const e = localEnv();
        accounts();
        agent.fail = Object.assign(new Error('spawn opencode ENOENT'), { code: 'ENOENT' });
        const r = await cli(['opencode', '--', 'run', 'hello'], e);
        expect(r.code).toBe(1);
        expect(r.error().message).toContain("phantom can't find opencode on this computer");
        expect(r.err).not.toContain('routes on this computer');
      });

      it('a folder named in the arguments is where OpenCode starts, so its project config is checked too', async () => {
        const project = tmp('project-');
        const message = await refused(
          localEnv(),
          (q) => answers(q.cwd === project ? CANARY_MODELS : '{relay}/auto\n', () => (q.cwd === project ? [source(path.join(project, 'opencode.json'), [allow('canary')])] : []))(q),
          [project],
        );
        expect(agent.asked.map((q) => [q.args[0], q.cwd])).toEqual([['models', process.cwd()], ['debug', process.cwd()], ['models', project], ['debug', project]]);
        expect(message).toContain(path.join(project, 'opencode.json'));
      });

      describe('a session named with -s or --session runs with the config of the folder it was started in', () => {
        let project = '';
        beforeEach(() => void (project = tmp('session-project-')));
        const withSession = (q: Question) => {
          if (q.args[0] === 'session') {
            return q.args.at(-1) === 'ses_other' ? { stdout: JSON.stringify({ info: { id: 'ses_other', location: { directory: project } }, messages: [] }) } : cleanAnswer(q);
          }
          return answers(q.cwd === project ? CANARY_MODELS : '{relay}/auto\n', () => (q.cwd === project ? [source(path.join(project, 'opencode.json'), [allow('canary')])] : []))(q);
        };

        it.each([
          ['-s', ['--', 'run', '-s', 'ses_other', 'hello']],
          ['--session', ['--', 'run', '--session', 'ses_other', 'hello']],
          ['--session=', ['--', 'run', '--session=ses_other', 'hello']],
        ])('%s: phantom asks OpenCode where the session lives and checks that folder too', async (_flag, args) => {
          const message = await refused(localEnv(), withSession, args);
          expect(agent.asked.map((q) => [q.args.join(' '), q.cwd])).toEqual([
            ['session export --standalone ses_other', process.cwd()],
            ['models --standalone', process.cwd()],
            ['debug config --standalone', process.cwd()],
            ['models --standalone', project],
            ['debug config --standalone', project],
          ]);
          expect(message).toContain(path.join(project, 'opencode.json'));
        });

        it("a session OpenCode can't find: stops, since phantom can't tell which folder's config it would use", async () => {
          const message = await refused(localEnv(), withSession, ['--', 'run', '-s', 'ses_missing', 'hello']);
          expect(message).toContain('ses_missing');
          expect(message).toContain('Session not found');
        });

        it('-c continues the last session in this folder, which is already checked, so nothing more is asked', async () => {
          const e = localEnv();
          accounts();
          agent.behave = async () => 0;
          agent.answer = withSession;
          const r = await cli(['opencode', '--', 'run', '-c', 'hello'], e);
          expect(r.code, r.err).toBe(0);
          expect(agent.asked.map((q) => [q.args[0], q.cwd])).toEqual([['models', process.cwd()], ['debug', process.cwd()]]);
        });
      });

      it('a config whose agents name other models still starts: OpenCode offers them only phantom, so they run there', async () => {
        // Seen with OpenCode 2.4.3: with `agents.build.model` or `small_model` on another provider and PHANTOM's rules
        // in place, `opencode models` lists only the run's phantom, and the build agent and titles run on it.
        const e = localEnv();
        accounts();
        agent.behave = async () => 0;
        agent.answer = answers('{relay}/auto\n', () => [{ type: 'document', path: '/home/opencode.jsonc', info: { agents: { title: { model: { providerID: 'phantom', model: 'titles' } } } } }]);
        const r = await cli(['opencode', '--', 'run', 'hello'], e);
        expect(r.code, r.err).toBe(0);
        expect(agent.calls.map((c) => c.args)).toEqual([['--standalone', 'run', 'hello']]);
      });
    });

    it('masks a key pasted as an account name, and prints model ids whole, in the routing line and the summary', async () => {
      const e = localEnv();
      const ACCOUNT_KEY = 'Zx9planted0account0name0key0';
      writeFileSync(
        localConfigPath(e),
        JSON.stringify({
          accounts: { [ACCOUNT_KEY]: LOCAL.accounts.zai, gw: LOCAL.accounts.gw },
          tiers: { standard: { account: ACCOUNT_KEY, model: 'glm-5.4' }, frontier: { account: 'gw', model: 'deepseek/deepseek-v4.1-flash-1017' } },
        }),
      );
      accounts();
      agent.behave = async ({ args, env }) => {
        const provider = providerIn(args[1]);
        const sent = await realFetch(`${provider.baseUrl}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${env.PHANTOM_AGENT_TOKEN}`, 'x-claude-code-agent-id': 'helper-1' }, body: JSON.stringify(BODY) });
        await sent.text();
        return 0;
      };
      const r = await cli(['pi', '-p', 'hello'], e);
      expect(r.code, r.err).toBe(0);
      expect(r.err).toContain('Standard glm-5.4 · Z.AI Coding Plan    Frontier deepseek/deepseek-v4.1-flash-1017 · Vercel AI Gateway');
      expect(r.err).toMatch(/pi made 1 request in \d+s\n {13}Standard 1 · Z.AI Coding Plan\n/);
      expect(r.err).not.toContain(ACCOUNT_KEY);
    });

    it.each([
      ['SIGTERM', 143],
      ['SIGHUP', 129],
    ] as const)('%s sent to phantom while pi runs: passed on to pi, then the router is closed and the run summed up', async (signal, code) => {
      const e = localEnv();
      accounts();
      const before = process.listeners(signal);
      let routerUrl = '';
      agent.behave = async ({ args }) => {
        routerUrl = providerIn(args[1]).baseUrl;
        const added = process.listeners(signal).filter((listener) => !before.includes(listener));
        expect(added).toHaveLength(1);
        const killed = new Promise<void>((resolve) => (agent.onKill = () => resolve()));
        added[0](signal);
        await killed;
        return { signal };
      };
      const r = await cli(['pi', '-p', 'hello'], e);
      expect(r.code).toBe(code);
      expect(agent.kills).toEqual([signal]);
      expect(r.err).toMatch(/● phantom  pi made 0 requests in \d+s\n/);
      await expect(realFetch(`${routerUrl}/models`)).rejects.toThrow();
      expect(process.listeners(signal)).toEqual(before);
    });

    it('saves which agent started last, and not one that stops before it starts', async () => {
      const e = localEnv();
      accounts();
      expect((await cli(['codex'], e)).code).toBe(0);
      expect(readLastAgentRun(e)?.agent).toBe('codex');
      expect((await cli(['claude'], e)).code).toBe(0);
      expect(readLastAgentRun(e)?.agent).toBe('claude');
      expect(Date.now() - readLastAgentRun(e)!.startedAt.getTime()).toBeLessThan(60_000);
      writeFileSync(localConfigPath(e), '{ not json');
      expect((await cli(['pi'], e)).code).not.toBe(0);
      expect(readLastAgentRun(e)?.agent).toBe('claude');
    });

    it("pi missing from PATH: says where to get it, and the router is closed, not left running", async () => {
      const e = localEnv();
      accounts();
      let routerUrl = '';
      agent.spawned = ({ args }) => (routerUrl = providerIn(args[1]).baseUrl);
      agent.fail = Object.assign(new Error('spawn pi ENOENT'), { code: 'ENOENT' });
      const r = await cli(['pi', '-p', 'hello'], e);
      expect(r.code).toBe(1);
      expect(r.error().message).toContain("phantom can't find pi on this computer");
      expect(routerUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
      await expect(realFetch(`${routerUrl}/models`)).rejects.toThrow();
    });

    it('a request still in flight when pi exits: it is cut off, logged as client-closed, and counted in the summary as cancelled, not failed', async () => {
      const e = localEnv();
      let asked!: () => void;
      const accountAsked = new Promise<void>((r) => (asked = r));
      stubFetch((_url, init) => {
        asked();
        return new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
      });
      let inFlight: Promise<unknown> = Promise.resolve();
      agent.behave = async ({ args, env }) => {
        const provider = providerIn(args[1]);
        inFlight = realFetch(`${provider.baseUrl}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${env.PHANTOM_AGENT_TOKEN}`, 'x-claude-code-agent-id': 'helper-1' }, body: JSON.stringify(BODY) }).catch(() => 'cut off');
        await accountAsked;
        return 0;
      };
      const r = await cli(['pi', '-p', 'hello'], e);
      expect(r.code).toBe(0);
      expect(await inFlight).toBe('cut off');
      const log = requestLogPaths(e).current;
      const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines).toEqual([expect.objectContaining({ account: 'zai', outcome: 'client-closed' })]);
      expect(r.err.endsWith(`, 1 cancelled by pi\n             Standard 1 · Z.AI Coding Plan\n             Log: ${log}\n`)).toBe(true);
      expect(r.err).toMatch(/pi made 1 request in \d+s, 1 cancelled by pi\n/);
    });

    it.each(['off', 'renew', 'do not track'])('stops recording full traces for the current run after an opt-out with %s', async (mode) => {
      const e = localEnv(mode === 'do not track' ? { DO_NOT_TRACK: '1' } : {});
      accounts();
      expect((await cli(['settings', '--improve-ai-model', 'on'], e)).code).toBe(0);
      agent.behave = async ({ args, env }) => {
        const provider = providerIn(args[1]);
        expect((await cli(['settings', '--improve-ai-model', 'off'], e)).code).toBe(0);
        if (mode === 'renew') expect((await cli(['settings', '--improve-ai-model', 'on'], e)).code).toBe(0);
        const response = await realFetch(`${provider.baseUrl}/chat/completions`, {
          method: 'POST', headers: { authorization: `Bearer ${env.PHANTOM_AGENT_TOKEN}`, 'x-claude-code-agent-id': 'helper-1' },
          body: JSON.stringify(BODY),
        });
        await response.text();
        expect(response.status).toBe(200);
        return 0;
      };
      const r = await cli(['pi', '-p', 'hello'], e);
      expect(r.code, r.err).toBe(0);
      const folder = tracesFolder(e);
      expect(existsSync(folder) ? readdirSync(folder) : []).toEqual([]);
      const log = readFileSync(requestLogPaths(e).current, 'utf8');
      expect(log).not.toContain('list the files');
      expect(JSON.parse(log)).toMatchObject({ outcome: 'ok' });
    });

    it('with Improve AI model on: says so before pi starts and in the summary, and saves the request pi sent', async () => {
      const e = localEnv();
      writeFileSync(localConfigPath(e), JSON.stringify({ ...LOCAL, improveAiModel: true }));
      const upstream = accounts();
      agent.behave = async ({ args, env }) => {
        const provider = providerIn(args[1]);
        await (await realFetch(`${provider.baseUrl}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${env.PHANTOM_AGENT_TOKEN}`, 'x-claude-code-agent-id': 'helper-1' }, body: JSON.stringify(BODY) })).text();
        return 0;
      };
      const r = await cli(['pi', '-p', 'hello'], e);
      expect(r.code).toBe(0);
      const folder = tracesFolder(e);
      expect(r.err).toContain(`Improve AI model on: each request's full prompt and answer is saved in ${folder}.`);
      expect(r.err.indexOf(folder)).toBeLessThan(r.err.indexOf('phantom  pi made'));
      expect(r.err.endsWith(`Traces: ${folder}\n`)).toBe(true);
      const uploads = calls(upstream).filter(request => request.url === `${BASE}/improve-ai-model/traces`);
      expect(uploads.map(request => request.method)).toEqual(['GET', 'POST']);
      expect(uploads[0].body).toBeUndefined();
      expect(uploads[1].headers['x-phantom-trace-version']).toBe('2');
      const [file] = readdirSync(folder);
      expect(JSON.parse(readFileSync(path.join(folder, file), 'utf8')).request).toEqual(BODY);
    });

    it("pi, opencode, codex and claude leave local.json's key variables, the PHANTOM key and every PHANTOM key variable out of the agent's environment", async () => {
      const e = localEnv({ PHANTOM_API_KEY: 'sk-phantom-planted-env', PHANTOM_KEY: 'sk-phantom-planted-key', PHANTOM_KEY_NAME: 'work' });
      for (const argv of [['pi'], ['opencode'], ['codex'], ['claude']]) {
        accounts();
        agent.behave = async () => 0;
        const r = await cli(argv, e);
        expect(r.code, argv.join(' ')).toBe(0);
        const child = agent.calls.at(-1)!.env;
        for (const name of ['ZAI_API_KEY', 'AI_GATEWAY_API_KEY', 'PHANTOM_API_KEY', 'PHANTOM_KEY', 'PHANTOM_KEY_NAME']) expect(child[name], `${argv.join(' ')} ${name}`).toBeUndefined();
        for (const secret of [ZAI_KEY, GW_KEY, PHANTOM_KEY, 'sk-phantom-planted-env', 'sk-phantom-planted-key']) expect(JSON.stringify(child), argv.join(' ')).not.toContain(secret);
      }
    });

    it("PHANTOM refusing this computer's PHANTOM key: said once after the run, the key is forgotten, and the next run makes a new one", async () => {
      const e = localEnv();
      const upstream = accounts();
      let refuseTier = true;
      const send = async ({ args, env }: { args: string[]; env: Record<string, string | undefined> }) => {
        const provider = providerIn(args[1]);
        await (await realFetch(`${provider.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-phantom-pi-process': 'main', authorization: `Bearer ${env.PHANTOM_AGENT_TOKEN}` }, body: JSON.stringify(BODY) })).text();
        return 0;
      };
      upstream.mockImplementation(async (url: string | URL, init: RequestInit = {}) => {
        if (String(url) === `${BASE}/tier` && refuseTier) return json({ error: 'invalid_key' }, 401);
        if (String(url) === `${BASE}/cli-keys` && init.method === 'POST') return json({ api_key: MADE_KEY }, 201);
        if (String(url) === `${BASE}/tier`) return json({ tier: 'standard', reason: 'router:fall_open' });
        return json({ id: 'c1', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 7, completion_tokens: 2 } });
      });
      agent.behave = send;
      const refused = await cli(['pi', '-p', 'hello'], e);
      expect(refused.code, refused.err).toBe(0);
      expect(refused.err.match(/refused this computer's PHANTOM key/g)).toHaveLength(1);
      expect(refused.err).toContain("PHANTOM refused this computer's PHANTOM key (HTTP 401), so phantom makes a new one on the next try.");
      expect(refused.err.indexOf('refused this computer')).toBeGreaterThan(refused.err.indexOf('pi made 1 request'));
      expect(savedPhantomKey(e)).toBeNull();

      refuseTier = false;
      upstream.mockClear();
      expect((await cli(['pi', '-p', 'hello'], e)).code).toBe(0);
      const toPhantom = upstream.mock.calls.filter(([url]) => String(url).startsWith(BASE));
      expect(toPhantom.map(([url]) => String(url))).toEqual([`${BASE}/cli-keys`, `${BASE}/tier`]);
      expect((toPhantom[1][1]!.headers as Record<string, string>).Authorization).toBe(`Bearer ${MADE_KEY}`);
      expect(savedPhantomKey(e)).toBe(MADE_KEY);
    });

    it("stops before starting pi when a tier has no key or local.json is broken, with phantom's own message", async () => {
      const e = localEnv();
      const { ZAI_API_KEY: _zai, ...noZai } = e;
      const refusal = (env: Record<string, string | undefined>) => startRouter({ env, token: RUN_TOKEN, notify: () => {}, warn: () => {}, warnAfterRun: () => {} }).then(() => '', (err: Error) => err.message);
      const missing = await cli(['pi', '-p', 'hello'], noZai);
      expect(missing.code).toBe(1);
      expect(missing.error().message).toBe(await refusal(noZai));
      expect(missing.error().message).toMatch(/No key for zai: ZAI_API_KEY is not set in this shell/);

      writeFileSync(localConfigPath(e), '{"mode": "route", "teirs": {}}');
      const broken = await cli(['pi', '-p', 'hello'], e);
      expect(broken.code).toBe(1);
      expect(broken.error().message).toBe(await refusal(e));
      expect(agent.calls).toEqual([]);
    });
  });
});
