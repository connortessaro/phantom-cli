import os from 'node:os';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { die } from '../core/errors.mts';
import { apiBase, request } from '../core/request.mts';
import type { CommandInput } from '../core/helpers.mts';
import type { Env } from '../core/state.mts';
import { keyId, PHANTOM_KEY_PREFIX, phantomKeyNotice, readNamedKey, resolveApiKey, startModel } from './phantom-key.mts';
import { loginCommand } from './login.mts';
import { startProxy, type ProxyAuth } from './proxy.mts';
import { runToken } from '../core/loopback.mts';
import { loadCatalog } from '../catalog/catalog.mts';
import { currentSession, OPENAI } from '../chatgpt/session.mts';
import { startRouter } from '../local/command.mts';
import { openCodeRoutingProblem } from './opencode-check.mts';
import { TIERS, TIER_NAME, isPlanAccount, localConfigPath, readLocalSettings, tiersSaved, type LocalConfig } from '../local/config.mts';
import { accountLabel } from '../local/accounts.mts';
import { colorOn, cutMiddle, paint, paintCommands, type Paint } from '../core/style.mts';
import type { RequestRecord } from '../local/request-log.mts';
import { fixCommand, shown } from '../local/keys.mts';
import { LOCAL_MODEL } from '../local/server.mts';
import { codexLocalModelCatalog } from './codex-catalog.mts';
import { lastAgentRunPath, rememberAgentRun } from './last-run.mts';

async function keyStatus(apiKey: string, baseUrl?: string) {
  const s = await request<{ credit_spent_usd: number; credit_balance_usd: number }>('GET', '/key/balance', apiKey, undefined, baseUrl);
  return Number.isFinite(s.credit_spent_usd) && Number.isFinite(s.credit_balance_usd) ? s : null;
}

export function onPath(bin: string): boolean {
  return spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { stdio: 'ignore' }).status === 0;
}

/** The prefix Claude Code's `/model` picker needs to keep a model: it drops ids without "claude" in them. The server strips it again. */
const CLAUDE_CODE_PREFIX = 'claude-code/';

function claudeModelName(model: string): string {
  return CLAUDE_CODE_PREFIX + (model.startsWith(CLAUDE_CODE_PREFIX) ? model.slice(CLAUDE_CODE_PREFIX.length) : model);
}

type RoutesOn = 'this-computer' | 'phantom-server';

type AgentSpec = {
  name: string;
  bin: string;
  prefix: string;
  launch(
    proxy: string,
    args: string[],
    env: Env,
    tmp: string,
    token: string,
    routesOn?: RoutesOn,
  ): {
    args: string[];
    env: Env;
    warning?: string;
  };
};

function withoutKeys(env: Env): Env {
  const child = { ...env };
  for (const name of ['PHANTOM_API_KEY', 'PHANTOM_KEY', 'PHANTOM_KEY_NAME', ...accountKeyVariables(env)]) delete child[name];
  for (const [name, value] of Object.entries(child)) if (value?.includes(PHANTOM_KEY_PREFIX)) delete child[name];
  return child;
}

function accountKeyVariables(env: Env): string[] {
  if (!existsSync(localConfigPath(env))) return [];
  const catalog = loadCatalog(env);
  return Object.values(readLocalSettings(env).accounts).flatMap((account) => [
    ...(!isPlanAccount(account) && account.signIn?.from === 'env' ? [account.signIn.name] : []),
    ...(Object.hasOwn(catalog, account.provider) ? catalog[account.provider].keyEnv : []),
  ]);
}

const hasModel = (args: string[]) => args.some((a) => a === '-m' || a === '--model' || a.startsWith('--model=') || /^model=/.test(a));

const piOptions = (args: string[]) => (args.includes('--') ? args.slice(0, args.indexOf('--')) : args);

function lastValue(args: string[], flag: string): string | undefined {
  const options = piOptions(args);
  const at = options.lastIndexOf(flag);
  return at === -1 ? undefined : options[at + 1];
}

type PiSettings = { enabledModels?: unknown; defaultProjectTrust?: unknown } | undefined;

function readJson(file: string): PiSettings {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * pi's agent folder: --agent-dir, then PI_CODING_AGENT_DIR, then ~/.pi/agent. A leading `~` means the home folder
 * and a relative path starts at `cwd`, as in pi 1.7.0 (`expandTildePath` in its dist/config.js, `resolvePath` in
 * dist/utils/paths.js).
 */
function piAgentDir(args: string[], env: Env, cwd: string): string {
  const home = env.HOME || os.homedir();
  const dir = lastValue(args, '--agent-dir') || env.PI_CODING_AGENT_DIR;
  if (!dir) return path.join(home, '.pi', 'agent');
  return path.resolve(cwd, dir === '~' ? home : dir.startsWith('~/') ? path.join(home, dir.slice(2)) : dir);
}

/**
 * Whether pi reads the project's own `.pi/settings.json`, decided the way pi 1.7.0 decides it before it starts
 * (`resolveProjectTrusted` in its dist/core/project-trust.js): the last -a/--approve or -na/--no-approve, then the
 * nearest folder trust.json names (dist/core/trust-manager.js), then `defaultProjectTrust` in the global settings.
 * undefined when none of them decides, and pi will ask at startup (or, without a screen, not trust the project).
 * An extension that answers pi's `project_trust` event decides before trust.json; phantom can't see that.
 */
function piTrustsProject(args: string[], agentDir: string, cwd: string, global: PiSettings): boolean | undefined {
  const flag = piOptions(args).findLast((a) => ['-a', '--approve', '-na', '--no-approve'].includes(a));
  if (flag) return flag === '-a' || flag === '--approve';
  const trust = readJson(path.join(agentDir, 'trust.json')) as Record<string, unknown> | undefined;
  let dir = realpathSync(cwd);
  for (;;) {
    const decision = Object.entries(trust ?? {}).find(([key]) => path.resolve(key) === dir)?.[1];
    if (typeof decision === 'boolean') return decision;
    if (path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  if (global?.defaultProjectTrust === 'always') return true;
  if (global?.defaultProjectTrust === 'never') return false;
  return undefined;
}

/**
 * The user's own pi model scope: the models pi's Ctrl+P cycles through and its /scoped-models lists (and the
 * extensions that read `ctx.scopedModels`, such as a /providers command). It is the user's --models when they pass
 * one. Otherwise it is `enabledModels` from pi's settings: the project's `.pi/settings.json` when it has the key and
 * pi trusts the project, else the global settings.json in pi's agent folder (pi merges the two, the project's
 * winning: dist/core/settings-manager.js `deepMergeSettings`). Empty means no scope, and pi then offers every model.
 * null means phantom can't tell, because the project has a scope and pi will ask whether to trust it.
 */
function piScope(args: string[], env: Env, cwd: string): string[] | null {
  const flag = lastValue(args, '--models');
  if (flag !== undefined) return flag.split(',').map((p) => p.trim()).filter(Boolean);
  const agentDir = piAgentDir(args, env, cwd);
  const global = readJson(path.join(agentDir, 'settings.json'));
  const project = readJson(path.join(cwd, '.pi', 'settings.json'));
  let enabledModels = global?.enabledModels;
  if (project?.enabledModels !== undefined) {
    const trusted = piTrustsProject(args, agentDir, cwd, global);
    if (trusted === undefined) return null;
    if (trusted) enabledModels = project.enabledModels;
  }
  return Array.isArray(enabledModels) ? enabledModels.filter((p): p is string => typeof p === 'string') : [];
}

function withoutModels(args: string[]): string[] {
  const end = piOptions(args).length;
  return args.filter((a, i) => i >= end || (a !== '--models' && args[i - 1] !== '--models'));
}

const OPENCODE_PROVIDER = `phantom-relay-${randomBytes(2).toString('hex')}`;
export type Agent = 'claude' | 'codex' | 'pi' | 'opencode';

export const AGENTS: Record<Agent, AgentSpec> = {
  claude: {
    name: 'Claude Code',
    bin: 'claude',
    prefix: '/claude-code',
    launch(proxy, args, env, _tmp, token, routesOn = 'phantom-server') {
      const start = routesOn === 'this-computer' ? LOCAL_MODEL : startModel(env);
      // --settings outranks settings.json, so an env block or apiKeyHelper
      // an older CLI's setup wrote can't send Claude Code past the proxy. The helper
      // reads the token from the environment, so it stays off the command line.
      // It is a shell builtin: it needs nothing on PATH, and a compiled phantom has no Node to run.
      const helper = 'echo "$PHANTOM_AGENT_TOKEN"';
      // The model an older CLI picked (phantom otherwise), unless the user names one. It goes in the
      // environment, which Claude Code ranks below --model and below a model in its settings file.
      const model = hasModel(args) || env.ANTHROPIC_MODEL ? {} : { ANTHROPIC_MODEL: claudeModelName(start) };
      // Claude Code's background calls (titles, summaries, the Explore agent that reads the code) go to its haiku
      // model. They follow the chosen model, and sit in --settings, which outranks the haiku model an older
      // CLI's setup wrote. A haiku model the user set in the shell stays theirs.
      const background = env.ANTHROPIC_DEFAULT_HAIKU_MODEL ? {} : { ANTHROPIC_DEFAULT_HAIKU_MODEL: claudeModelName(start) };
      const discovery = routesOn === 'this-computer' ? {} : { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1' };
      const vars = { ANTHROPIC_BASE_URL: proxy, ...discovery, ENABLE_TOOL_SEARCH: 'true', ...background };
      const { ANTHROPIC_AUTH_TOKEN: _auth, ...rest } = withoutKeys(env);
      return {
        args: ['--settings', JSON.stringify({ apiKeyHelper: helper, env: vars }), ...args],
        // Claude Code does not know the model `claude-code/phantom`, so it warns and guesses a window. Phantom's
        // models take about a million tokens, which is what it guesses; this says so and ends the warning. A window the user set stays theirs.
        env: { ...rest, ...model, ...(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS ? {} : { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576' }), ANTHROPIC_BASE_URL: proxy, ANTHROPIC_API_KEY: token, PHANTOM_AGENT_TOKEN: token },
      };
    },
  },
  codex: {
    name: 'Codex',
    bin: 'codex',
    prefix: '/codex',
    launch(proxy, args, env, tmp, token, routesOn = 'phantom-server') {
      const base = `${proxy}/v1`;
      const onServer = routesOn === 'phantom-server';
      const localModelCatalog = path.join(tmp, 'codex-models.json');
      if (!onServer) writeFileSync(localModelCatalog, codexLocalModelCatalog(), { mode: 0o600 });
      const provider: Array<[string, string]> = [
        ['name', 'Phantom AI (phantom)'],
        ['base_url', base],
        ['wire_api', 'responses'],
        ['env_key', 'PHANTOM_AGENT_TOKEN'],
        ...(onServer ? [['model_catalog_url', `${base}/models`] as [string, string]] : []),
      ];
      // phantom_run, not phantom: an older CLI's setup saved [model_providers.phantom],
      // and -c merges into a table, so keys added there by hand would ride along.
      const config = [
        'model_provider="phantom_run"',
        ...provider.map(([k, v]) => `model_providers.phantom_run.${k}=${JSON.stringify(v)}`),
        ...(onServer ? ['features.api_key_model_discovery=true'] : [`model_catalog_json=${JSON.stringify(localModelCatalog)}`]),
        ...(hasModel(args) ? [] : [`model=${JSON.stringify(onServer ? startModel(env) : LOCAL_MODEL)}`]),
      ];
      return { args: [...config.flatMap((c) => ['-c', c]), ...args], env: { ...withoutKeys(env), OPENAI_BASE_URL: base, PHANTOM_AGENT_TOKEN: token } };
    },
  },
  pi: {
    name: 'pi',
    bin: 'pi',
    prefix: '/coding-agent',
    launch(proxy, args, env, tmp, token, routesOn = 'phantom-server') {
      const start = routesOn === 'this-computer' ? LOCAL_MODEL : startModel(env);
      const file = path.join(tmp, 'phantom-provider.ts');
      const model = { id: start, name: 'Phantom AI (phantom)', reasoning: true, input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 64_000 };
      const provider = { baseUrl: `${proxy}/v1`, api: 'openai-completions', apiKey: '$PHANTOM_AGENT_TOKEN', models: [model] };
      writeFileSync(file, piExtension(provider), { mode: 0o600 });
      // phantom's model joins the user's model scope for this run, so Ctrl+P and /scoped-models offer it next to
      // their own models and they can switch back to it. pi 1.7.0 (@earendil-works/pi-coding-agent) builds the
      // scope once at startup from --models, or from enabledModels in its settings when there is no --models; a
      // --models replaces enabledModels, and a second --models replaces the first (its dist/main.js,
      // `parsed.models ?? settingsManager.getEnabledModels()`, and dist/cli/args.js; docs/settings.md
      // "enabledModels", docs/cli.md "--models"). It matches the models an extension registers (docs/extensions.md
      // "ctx.scopedModels"), and extensions can only read the scope, not add to it. So phantom passes one
      // --models: its model, then the user's own scope. pi's settings are only read. phantom passes none, and pi
      // keeps its own scope, when there is no scope (pi already offers every model, and a --models would narrow
      // that), when the scope already has a phantom/ model, when phantom can't tell which scope pi will use, and
      // when a pattern has a comma: pi splits --models at every comma, so `claude-{sonnet,opus}*` would break.
      const scope = piScope(args, env, process.cwd());
      const comma = scope?.find((p) => p.includes(','));
      const joins = scope !== null && scope.length > 0 && !comma && !scope.some((p) => p.startsWith('phantom/'));
      const models = joins ? ['--models', [`phantom/${start}`, ...scope].join(',')] : [];
      const rest = joins ? withoutModels(args) : args;
      return {
        args: ['-e', file, ...models, ...(hasModel(args) ? [] : ['--provider', 'phantom', '--model', start]), ...rest],
        env: { ...withoutKeys(env), PHANTOM_AGENT_TOKEN: token },
        ...(comma ? { warning: `phantom: pi's model pattern ${comma} has a comma, which --models can't carry, so phantom/${start} isn't in pi's model scope this run (Ctrl+P and /scoped-models won't offer it).` } : {}),
      };
    },
  },
  opencode: {
    name: 'OpenCode',
    bin: 'opencode',
    prefix: '/coding-agent',
    launch(proxy, args, env, _tmp, token, routesOn = 'phantom-server') {
      const start = routesOn === 'this-computer' ? LOCAL_MODEL : startModel(env);
      // OpenCode 2.4.3 reads a whole config from OPENCODE_CONFIG_CONTENT and merges it over the user's
      // ~/.config/opencode/opencode.jsonc, winning where both set a value, so the user's file stays untouched.
      // The `providers` shape is OpenCode's v2 one (https://opencode.ai/docs/providers/): `package`,
      // `settings.baseURL`, and `env`, the variables the key is read from when OpenCode calls, so the key is
      // never in the config. The provider's id, `phantom-relay-<4 letters>`, is new for each phantom run, so no
      // user config can name it: settings a user gives their own `phantom` provider or its models (a model's
      // `settings.baseURL`, say) would merge into a provider named `phantom` and send its calls elsewhere.
      // `policies` (https://opencode.ai/docs/config/) deny every other provider, OpenCode's free models and the
      // user's own `phantom` included: its title, summary and compaction jobs then have only phantom to run on.
      // 2.4.3 reads a `small_model` as the title agent's model (`agents.title`), and with these rules a model on
      // another provider is not offered, so titles run on phantom too. A user's own rules can still turn
      // providers back on, so {@link openCodeRoutingProblem} checks before each run.
      const config = {
        model: `${OPENCODE_PROVIDER}/${start}`,
        policies: [
          { action: 'provider.use', resource: '*', effect: 'deny' },
          { action: 'provider.use', resource: OPENCODE_PROVIDER, effect: 'allow' },
        ],
        providers: {
          [OPENCODE_PROVIDER]: {
            name: 'Phantom AI (phantom)',
            package: '@opencode/ai/providers/openai-compatible',
            env: ['PHANTOM_AGENT_TOKEN'],
            settings: { baseURL: `${proxy}/v1` },
            models: { [start]: { name: start } },
          },
        },
      };
      // --standalone runs OpenCode on a server of its own for this run. Without it OpenCode talks to its
      // shared background server, which "owns sessions, configuration" (https://opencode.ai/docs/cli/) and
      // never sees this run's config or token.
      return { args: ['--standalone', ...args], env: { ...withoutKeys(env), OPENCODE_CONFIG_CONTENT: JSON.stringify(config), PHANTOM_AGENT_TOKEN: token } };
    },
  },
};

// pi 1.7.0 docs/extensions.md: "after_provider_response" (each HTTP response's status and lowercased headers),
// "model_select", "ctx.hasUI", and ctx.ui.setStatus (footer) and ctx.ui.notify.
const NOTICE_REPEAT_MS = 10 * 60 * 1000;

function piExtension(provider: object): string {
  return [
    'export default function (pi) {',
    `  pi.registerProvider('phantom', ${JSON.stringify(provider)});`,
    '  const shownAt = new Map();',
    "  pi.on('after_provider_response', (event, ctx) => {",
    "    const status = event.headers['x-phantom-local-status'];",
    '    if (!status || !ctx.hasUI) return;',
    "    ctx.ui.setStatus('phantom', status);",
    "    const notice = event.headers['x-phantom-local-notice'];",
    '    if (!notice) return;',
    '    const lastShown = shownAt.get(notice);',
    `    if (lastShown !== undefined && Date.now() - lastShown < ${NOTICE_REPEAT_MS}) return;`,
    '    shownAt.set(notice, Date.now());',
    "    ctx.ui.notify(notice, 'warning');",
    '  });',
    "  pi.on('model_select', (event, ctx) => {",
    "    if (ctx.hasUI && event.model.provider !== 'phantom') ctx.ui.setStatus('phantom', undefined);",
    '  });',
    '}',
    '',
  ].join('\n');
}

function waitFor(bin: string, args: string[], env: Env): Promise<number> {
  const pipeOut = !process.stdout.isTTY;
  const pipeErr = !process.stderr.isTTY;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ['inherit', pipeOut ? 'pipe' : 'inherit', pipeErr ? 'pipe' : 'inherit'],
      env: env as NodeJS.ProcessEnv,
    });
    const streamsDone: Promise<void>[] = [];
    const forward = (from: NodeJS.ReadableStream | null, to: NodeJS.WriteStream) => {
      if (!from) return;
      streamsDone.push(
        new Promise<void>((done) => {
          from.on('data', (chunk) => {
            if (!to.write(chunk)) from.pause();
          });
          const onDrain = () => from.resume();
          to.on('drain', onDrain);
          from.on('end', () => {
            to.off('drain', onDrain);
            if (to.writableNeedDrain) {
              to.once('drain', done);
            } else {
              done();
            }
          });
          from.on('error', () => {
            to.off('drain', onDrain);
            done();
          });
        }),
      );
    };
    const hasRealPipes = typeof child.pid === 'number' && Boolean((pipeOut && child.stdout) || (pipeErr && child.stderr));
    if (hasRealPipes && pipeOut) forward(child.stdout, process.stdout);
    if (hasRealPipes && pipeErr) forward(child.stderr, process.stderr);

    const ignore = () => {};
    const passOn = (signal: NodeJS.Signals) => child.kill(signal);
    process.on('SIGINT', ignore);
    process.on('SIGTERM', passOn);
    process.on('SIGHUP', passOn);
    const done = () => {
      process.off('SIGINT', ignore);
      process.off('SIGTERM', passOn);
      process.off('SIGHUP', passOn);
    };
    child.on('error', (err: NodeJS.ErrnoException) => {
      done();
      reject(err.code === 'ENOENT' ? new Error(notInstalled(bin)) : err);
    });
    child.on(hasRealPipes ? 'close' : 'exit', (code: number | null, signal: NodeJS.Signals | null) => {
      done();
      void Promise.all(streamsDone).then(() => {
        resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1));
      });
    });
  });
}

export const ROUTES_HERE: readonly Agent[] = ['pi', 'opencode', 'claude', 'codex'];

function nothingToRunOn(name: Agent, server: boolean): string {
  if (ROUTES_HERE.includes(name) && !server) return `phantom ${name} has no routing set up yet. Run phantom settings to choose your accounts and models, then phantom ${name} again.`;
  return `phantom ${name} --server needs a Phantom key. Run phantom login, or set PHANTOM_API_KEY. To route on your own accounts instead, run phantom settings, then phantom ${name}.`;
}

async function signIn(input: CommandInput): Promise<void> {
  await loginCommand({ ...input, subcommand: undefined, flags: {}, io: { ...input.io, stdout: input.io.stderr } });
}

export async function agentCommand(input: CommandInput): Promise<number> {
  const { argv, env, io, baseUrl } = input;
  const name = argv[0] as Agent;
  const spec = AGENTS[name];
  let keyName: string | undefined;
  let server = false;
  let i = 1;
  const value = (flag: string) => {
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) die(`${flag} needs a value`);
    return v;
  };
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      i++;
      break;
    }
    if (a === '--key') keyName = value(a);
    else if (a === '--server') server = true;
    else break;
  }
  const agentArgs = argv.slice(i);
  if (ROUTES_HERE.includes(name) && !server && !keyName && tiersSaved(env)) return routeOnThisComputer(name, agentArgs, input);

  let found = keyName ? null : resolveApiKey(env, baseUrl);
  if (!found && !keyName && io.isTTY && (server || !ROUTES_HERE.includes(name))) {
    await signIn(input);
    found = resolveApiKey(env, baseUrl);
  }
  const apiKey = keyName ? readNamedKey(env, keyName) : found?.key;
  if (!apiKey) die(nothingToRunOn(name, server), 'no_key');
  const notice = phantomKeyNotice(env, found);
  if (notice) io.stderr(`phantom: ${notice}\n`);
  await stopIfOpenCodeCouldSkipPhantom(name, agentArgs, env, 'phantom-server');

  const auth: ProxyAuth = { kind: 'key', apiKey };
  const before = await keyStatus(apiKey, baseUrl).catch(() => null);
  const report = async () => {
    const after = await keyStatus(apiKey, baseUrl).catch(() => null);
    if (!before || !after) return `could not read spend for key ${keyId(apiKey)}`;
    return `charged $${(after.credit_spent_usd - before.credit_spent_usd).toFixed(6)} on key ${keyId(apiKey)}, $${after.credit_balance_usd.toFixed(6)} available`;
  };

  const origin = apiBase(baseUrl || env.PHANTOM_BASE_URL).replace(/\/+$/, '').replace(/\/v1$/, '');
  const token = runToken();
  // Codex speaks the Responses API, the one wire format the ChatGPT plan takes, so on Phantom's server only Codex can use the ChatGPT sign-in.
  const chatgpt = name === 'codex' ? () => currentSession(env) : undefined;
  if (chatgpt && (await chatgpt()).kind === 'signed-in') io.stderr(`phantom: Using ChatGPT plan for openai/ models; other models spend Phantom credit. Manage usage: ${OPENAI.usage}\n`);
  const onPlanSkipped = (why: string) => io.stderr(`phantom: skipped the ChatGPT plan, so Phantom AI serves this request on your Phantom credit: ${why}.\n`);
  const proxy = await startProxy({ upstream: `${origin}${spec.prefix}`, auth, token, chatgpt, onPlanSkipped });
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'phantom-agent-'));
  try {
    const { args, env: childEnv, warning } = spec.launch(proxy.url, agentArgs, env, tmp, token);
    if (warning) io.stderr(warning + '\n');
    saveLastAgentRun(name, input);
    const code = await waitFor(spec.bin, args, childEnv);
    await proxy.close();
    const plan = proxy.direct ? ` and ${proxy.direct} on your ChatGPT plan` : '';
    io.stderr(`phantom: ${name} made ${proxy.forwarded} request${proxy.forwarded === 1 ? '' : 's'} to Phantom AI${plan}${proxy.rejected ? `, and refused ${proxy.rejected} from other programs` : ''}; ${await report()}.\n`);
    return code;
  } finally {
    await proxy.close().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
}

function saveLastAgentRun(name: Agent, { env, io }: CommandInput, say: (line: string) => string = (line) => `phantom: ${line}`): void {
  try {
    rememberAgentRun(env, name, new Date());
  } catch (err) {
    io.stderr(say(`could not save which agent ran last at ${lastAgentRunPath(env)} (${(err as NodeJS.ErrnoException).code ?? 'error'}). ${AGENTS[name].name} still starts.`) + '\n');
  }
}

async function routeOnThisComputer(name: Agent, agentArgs: string[], input: CommandInput): Promise<number> {
  const { env, io } = input;
  const spec = AGENTS[name];
  await stopIfOpenCodeCouldSkipPhantom(name, agentArgs, env, 'this-computer');
  if (!resolveApiKey(env) && io.isTTY) await signIn(input);
  const p = paint(env, colorOn(env, io.isTTY));
  const warning = (line: string) => `  ${p.yellow('!')} ${paintCommands(p, line.replace(/^phantom: /, ''))}`;
  const token = runToken();
  const records: RequestRecord[] = [];
  const atStart: string[] = [];
  const afterRun = new Set<string>();
  let router: Awaited<ReturnType<typeof startRouter>>;
  try {
    router = await startRouter({
      env,
      token,
      notify: (line) => atStart.push(line),
      warn: (line) => afterRun.add(line),
      warnAfterRun: (line) => afterRun.add(line),
      onRequest: (record) => records.push(record),
    });
  } catch (err) {
    if (atStart.length) io.stderr(atStart.map(warning).join('\n') + '\n');
    throw err;
  }
  const labelOf = (account: string) => accountLabel(loadCatalog(env), router.config.accounts, account);
  io.stderr([...startLines(p, name, router.config, labelOf, router.tracesFolder, io.isTTY ? io.columns : undefined), ...atStart.map(warning)].join('\n') + '\n');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'phantom-agent-'));
  try {
    const launched = spec.launch(router.url, agentArgs, env, tmp, token, 'this-computer');
    if (launched.warning) io.stderr(warning(launched.warning) + '\n');
    saveLastAgentRun(name, input, warning);
    const startedAt = Date.now();
    const code = await waitFor(spec.bin, launched.args, launched.env);
    await router.close();
    const summary = runSummary(p, name, records, Date.now() - startedAt, router.config, labelOf, router.logFile, router.tracesFolder, io.isTTY ? io.columns : undefined);
    io.stderr([...summary, ...[...afterRun, ...largeToolSchemasNotice(name, records)].map(warning)].join('\n') + '\n');
    return code;
  } finally {
    await router.close().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
}

const UNDER_PHANTOM = ' '.repeat('  ● phantom  '.length);

function fairShares(lengths: number[], room: number): number[] {
  const shares = lengths.map(() => 0);
  let left = room;
  const order = lengths.map((length, index) => ({ length, index })).sort((x, y) => x.length - y.length);
  order.forEach(({ length, index }, k) => {
    shares[index] = Math.min(length, Math.floor(left / (order.length - k)));
    left -= shares[index];
  });
  return shares;
}

const MIN_MODEL = 12;

function tierLines(p: Paint, config: LocalConfig, labelOf: (account: string) => string, columns: number | undefined): string[] {
  const parts = TIERS.map((tier) => ({ name: TIER_NAME[tier], model: shown(config.tiers[tier].model), account: labelOf(config.tiers[tier].account) }));
  const text = (part: (typeof parts)[number], room: number) => `${part.name} ${cutMiddle(part.model, room)} ${p.muted('·')} ${part.account}`;
  if (!columns) return [UNDER_PHANTOM + parts.map((part) => text(part, Infinity)).join('    ')];
  const fixed = UNDER_PHANTOM.length + parts.reduce((sum, part) => sum + part.name.length + 4 + part.account.length, 0) + 4 * (parts.length - 1);
  const shares = fairShares(parts.map((part) => part.model.length), columns - 1 - fixed);
  if (shares.every((share, k) => share >= Math.min(MIN_MODEL, parts[k].model.length))) return [UNDER_PHANTOM + parts.map((part, k) => text(part, shares[k])).join('    ')];
  return parts.map((part) => UNDER_PHANTOM + text(part, Math.max(MIN_MODEL, columns - 1 - UNDER_PHANTOM.length - part.name.length - 4 - part.account.length)));
}

function startLines(p: Paint, name: Agent, config: LocalConfig, labelOf: (account: string) => string, tracesFolder: string | null, columns: number | undefined): string[] {
  return [
    `  ${p.lime('●')} ${p.bold('phantom')}  ${name} routes on this computer`,
    ...tierLines(p, config, labelOf, columns),
    ...(tracesFolder ? [`${UNDER_PHANTOM}${p.muted(`Improve AI model on: each request's full prompt and answer is saved in ${tracesFolder}.`)}`] : []),
  ];
}

export function runLength(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const twoDigits = (n: number) => String(n).padStart(2, '0');

function refusedKeyLines(p: Paint, records: RequestRecord[], config: LocalConfig, labelOf: (account: string) => string, columns: number | undefined): string[] {
  const refused = new Map<string, RequestRecord>();
  for (const record of records) {
    const account = config.accounts[record.account];
    if ((record.status === 401 || record.status === 403) && account && !isPlanAccount(account) && !refused.has(record.account)) refused.set(record.account, record);
  }
  return [...refused.values()].flatMap((record) => {
    const at = new Date(record.at);
    const refusal = `${labelOf(record.account)} refused its key (${record.status}) at ${twoDigits(at.getHours())}:${twoDigits(at.getMinutes())}.`;
    const fix = fixCommand(record.account);
    const fitsOnOneLine = !columns || 4 + refusal.length + 2 + fix.length < columns;
    return fitsOnOneLine
      ? [`  ${p.red('✗')} ${refusal}  ${p.cyan(fix)}`]
      : [`  ${p.red('✗')} ${refusal}`, `    ${p.cyan(fix)}`];
  });
}

const LARGE_TOOL_SCHEMAS_BYTES = 200 * 1024;

function largeToolSchemasNotice(name: Agent, records: RequestRecord[]): string[] {
  const largest = records.reduce<RequestRecord['signals'] | null>((most, { signals }) => (signals.tool_schema_bytes > (most?.tool_schema_bytes ?? LARGE_TOOL_SCHEMAS_BYTES) ? signals : most), null);
  if (!largest) return [];
  const { tool_schemas, tool_schema_bytes } = largest;
  const kilobytes = Math.round(tool_schema_bytes / 1024).toLocaleString('en-US');
  const tokens = (Math.round(tool_schema_bytes / 4 / 1000) * 1000).toLocaleString('en-US');
  return [`${name}'s largest request carried ${tool_schemas.toLocaleString('en-US')} tool schemas, ${kilobytes} KB or about ${tokens} tokens. Turn off the MCP servers you don't need to send fewer; ${AGENTS[name].bin} mcp list shows them.`];
}

function runSummary(p: Paint, name: Agent, records: RequestRecord[], ms: number, config: LocalConfig, labelOf: (account: string) => string, logFile: string | null, tracesFolder: string | null, columns: number | undefined): string[] {
  const cancelled = records.filter((r) => r.outcome === 'client-closed').length;
  const failed = records.filter((r) => r.outcome !== 'ok' && r.outcome !== 'client-closed').length;
  const made = [
    `${name} made ${records.length} ${records.length === 1 ? 'request' : 'requests'} in ${runLength(ms)}`,
    ...(cancelled ? [`${cancelled} cancelled by ${name}`] : []),
    ...(failed ? [`${failed} failed`] : []),
  ].join(', ');
  const tiers = TIERS.flatMap((tier) => {
    const onTier = records.filter((r) => r.picked === tier);
    return onTier.length ? [`${TIER_NAME[tier]} ${onTier.length} ${p.muted('·')} ${[...new Set(onTier.map((r) => labelOf(r.account)))].join(', ')}`] : [];
  });
  return [
    `  ${p.lime('●')} ${p.bold('phantom')}  ${made}`,
    ...(tiers.length ? [`${UNDER_PHANTOM}${tiers.join('    ')}`] : []),
    `${UNDER_PHANTOM}${p.muted(logFile ? `Log: ${logFile}` : 'No log: local.json turns it off.')}`,
    ...(tracesFolder ? [`${UNDER_PHANTOM}${p.muted(`Traces: ${tracesFolder}`)}`] : []),
    ...refusedKeyLines(p, records, config, labelOf, columns),
  ];
}

async function stopIfOpenCodeCouldSkipPhantom(name: Agent, agentArgs: string[], env: Env, routesOn: RoutesOn): Promise<void> {
  if (name !== 'opencode') return;
  const run = AGENTS.opencode.launch('http://127.0.0.1:9', agentArgs, env, '', 'not-a-token', routesOn);
  const problem = await openCodeRoutingProblem(run.env, agentArgs, process.cwd()).catch((err: NodeJS.ErrnoException) => {
    throw err.code === 'ENOENT' ? new Error(notInstalled('opencode')) : err;
  });
  if (problem) die(problem, 'opencode_config');
}
const INSTALL: Record<string, string> = {
  claude: 'Claude Code: https://code.claude.com/docs/en/setup',
  codex: 'Codex: npm install -g @openai/codex',
  opencode: 'OpenCode: https://opencode.ai/docs/',
};

function notInstalled(bin: string): string {
  const how = INSTALL[bin];
  return `phantom can't find ${bin} on this computer: it isn't installed, or isn't on your PATH.${how ? ` Install ${how}, then run this again.` : ' Install it, then run this again.'}`;
}
