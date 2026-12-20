import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { AGENTS } from '../src/agents/command.mts';
import { runToken } from '../src/core/loopback.mts';
import { isObject } from '../src/local/chat-answer.mts';
import { TIERS, formatTarget, type LocalConfig, type Tier } from '../src/local/config.mts';
import { phantomPicker, type AskForTier, type TierPick } from '../src/local/decide.mts';
import { redactSecrets } from '../src/local/redact.mts';
import { startLocalServer } from '../src/local/server.mts';
import { fixtureProvider, gradeTask, snapshot, task } from './task-eval-fixture.mts';

const exec = promisify(execFile);
const MAX_ATTEMPTS = 6;
const TIME_LIMIT_MS = 60_000;
const MAX_OUTPUT_TOKENS = 2048;
const USAGE_SOURCE = 'provider-reported';
const REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const title = 'PHANTOM task evaluation';

const help = `Usage
  pnpm eval:task [--opencode <binary>]
  pnpm eval:task --config <file> [--opencode <binary>]

The default runs OpenCode with synthetic inference and a synthetic tier decision.
A config uses your endpoints and may make paid requests. It expects this JSON shape.

  {
    "reasoningEffort": "low",
    "classifier": { "url": "https://phantom.codes/v1/tier", "keyEnv": "PHANTOM_EVAL_TIER_KEY" },
    "standard": { "url": "https://provider.example/v1/chat/completions", "model": "standard-model", "keyEnv": "STANDARD_KEY" },
    "frontier": { "url": "https://provider.example/v1/chat/completions", "model": "frontier-model", "keyEnv": "FRONTIER_KEY" }
  }

Use environment variables for credentials. Loopback endpoints can omit keyEnv.
An optional reasoningEffort pins the same setting across all three arms.
The JSON report records token usage and sums USD charges when every provider attempt reports a charge.
`;

type Endpoint = { url: string; key?: string };
type Model = Endpoint & { model: string };
type Models = Record<Tier, Model>;
type TokenUsage = { inputTokens: number; outputTokens: number; cachedInputTokens: number | null; reasoningTokens: number | null };
type Receipt = { models: string[]; charge: number | null; status: number | null; usage: TokenUsage | null };
type Providers = { models: Models; send: typeof fetch; ask: AskForTier; secrets: string[]; reasoningEffort?: string };
type Arm = Tier | 'phantom';

function endpoint(value: unknown, name: string, env: NodeJS.ProcessEnv): Endpoint {
  if (!isObject(value) || typeof value.url !== 'string') throw new Error(`Provide a URL for ${name}.`);
  const url = new URL(value.url);
  const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || url.username || url.password) throw new Error(`Use HTTPS or loopback with credentials supplied separately for ${name}.`);
  if (local && value.keyEnv === undefined) return { url: url.href };
  if (typeof value.keyEnv !== 'string' || !/^[A-Za-z_]\w*$/.test(value.keyEnv)) throw new Error(`Provide a key environment variable name for ${name}.`);
  const key = env[value.keyEnv]?.trim();
  if (!key) throw new Error(`Set ${value.keyEnv} for ${name}.`);
  return { url: url.href, key };
}

export function providersFor(config: unknown, env: NodeJS.ProcessEnv): Providers {
  if (!isObject(config)) throw new Error('The eval config must be a JSON object.');
  const { reasoningEffort } = config;
  if (reasoningEffort !== undefined &&
      (typeof reasoningEffort !== 'string' || !REASONING_EFFORTS.has(reasoningEffort))) {
    throw new Error('Set reasoningEffort to none, minimal, low, medium, high, xhigh, or max.');
  }
  const classifier = endpoint(config.classifier, 'classifier', env);
  const models = Object.fromEntries(TIERS.map((tier) => {
    const value = config[tier];
    if (!isObject(value) || typeof value.model !== 'string' || !value.model.trim()) throw new Error(`Provide the ${tier} model ID.`);
    return [tier, { ...endpoint(value, tier, env), model: value.model.trim() }];
  })) as Models;
  if (models.standard.model === models.frontier.model && models.standard.url === models.frontier.url) {
    throw new Error('Choose distinct Standard and Frontier models.');
  }
  const secrets = [classifier.key, models.standard.key, models.frontier.key].filter((key): key is string => key !== undefined);
  return { models, secrets, reasoningEffort, send: fetch, async ask(messages, _session, sensitivity, heldRequests) {
    const response = await fetch(classifier.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', 'x-phantom-held-requests': String(heldRequests ?? 0),
        ...(classifier.key && { authorization: `Bearer ${classifier.key}` }) },
      body: JSON.stringify({ messages, sensitivity }),
    });
    if (!response.ok) throw new Error(`Classifier returned HTTP ${response.status}.`);
    const result: unknown = await response.json();
    if (!isObject(result) || (result.tier !== 'standard' && result.tier !== 'frontier') ||
        typeof result.reason !== 'string' || !/^[\w:-]{1,80}$/.test(result.reason) || result.reason === 'router:unavailable') {
      throw new Error('Classifier returned no usable routing decision.');
    }
    return { tier: result.tier, reason: result.reason };
  } };
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function receiptOf(response: { status: number; type: string; body: string }): Receipt {
  const rows = response.type.includes('text/event-stream')
    ? response.body.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim())
    : [response.body];
  const models = new Set<string>();
  let charge: number | null = null;
  let usage: TokenUsage | null = null;
  for (const row of rows) {
    if (!row || row === '[DONE]') continue;
    let value: unknown;
    try { value = JSON.parse(row); } catch { continue; }
    if (!isObject(value)) continue;
    if (typeof value.model === 'string' && value.model) models.add(value.model);
    if (!isObject(value.usage)) continue;
    if (typeof value.usage.cost === 'number' && value.usage.cost >= 0) {
      const micros = Math.round(value.usage.cost * 1_000_000);
      if (Number.isSafeInteger(micros)) charge = micros;
    }
    const inputTokens = tokenCount(value.usage.prompt_tokens);
    const outputTokens = tokenCount(value.usage.completion_tokens);
    if (inputTokens === null || outputTokens === null) continue;
    const cachedInputTokens = isObject(value.usage.prompt_tokens_details)
      ? tokenCount(value.usage.prompt_tokens_details.cached_tokens) : null;
    const reasoningTokens = isObject(value.usage.completion_tokens_details)
      ? tokenCount(value.usage.completion_tokens_details.reasoning_tokens) : null;
    usage = {
      inputTokens, outputTokens,
      cachedInputTokens: cachedInputTokens !== null && cachedInputTokens <= inputTokens ? cachedInputTokens : null,
      reasoningTokens: reasoningTokens !== null && reasoningTokens <= outputTokens ? reasoningTokens : null,
    };
  }
  return { models: [...models], charge, status: response.status, usage };
}

function fixtureProviders(): Providers {
  return {
    models: {
      standard: { model: 'fixture-standard', url: 'http://127.0.0.1/fixture' },
      frontier: { model: 'fixture-frontier', url: 'http://127.0.0.1/fixture' },
    },
    secrets: [],
    send: fixtureProvider,
    ask: async () => ({ tier: 'frontier', reason: 'fixture:choose-frontier' }),
  };
}

async function chooseTier(ask: AskForTier): Promise<TierPick> {
  const picker = phantomPicker({ askForTier: ask, warn: () => {} });
  const pick = await picker(new Headers(), [{
    role: 'user',
    content: `${task.prompt}\n\nAvailable tools: read and edit ${task.filename}.\nStarting file:\n${snapshot}`,
  }]);
  if (pick.noTier) throw new Error(`PHANTOM could not pick a tier for this eval (${pick.noTier.cause}).`);
  return pick;
}

async function runArm(arm: Arm, pick: TierPick, providers: Providers, binary: string) {
  const started = performance.now();
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'phantom-task-eval-')));
  const folder = path.join(root, 'project');
  const { model, url, key } = providers.models[pick.tier];
  const usesOpenAIEndpoint = new URL(url).hostname === 'api.openai.com';
  const target = { account: 'eval', model };
  const config: LocalConfig = {
    tiers: { standard: target, frontier: target }, accounts: { eval: { provider: 'eval', host: null, signIn: null } },
    improveAiModel: false, log: false, sensitivity: 'balanced',
  };
  const token = runToken();
  const receipts: Promise<Receipt>[] = [];
  let capped = false;
  let failedResponse = false;
  let proxy: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  let agentExit: 'completed' | 'timeout' | 'error' = 'error';
  try {
    mkdirSync(folder);
    writeFileSync(path.join(folder, task.filename), snapshot, { mode: 0o600 });
    proxy = await startLocalServer({
      config, endpoints: { [formatTarget(target)]: url }, keys: { eval: key ?? 'fixture-key' },
      token, connected: true, opencode: true, picker: async () => pick, warn: () => {},
      record: (record) => { if (record.outcome !== 'ok') failedResponse = true; },
      fetchChatCompletions: async (input, init) => {
        if (receipts.length >= MAX_ATTEMPTS) {
          capped = true;
          return Response.json({ error: { message: 'The eval reached its provider attempt limit.' } }, { status: 400 });
        }
        const body = JSON.parse(String(init?.body));
        const limit = usesOpenAIEndpoint || 'max_completion_tokens' in body ? 'max_completion_tokens' : 'max_tokens';
        const outputTokens = Math.min(
          tokenCount(body.max_tokens) ?? MAX_OUTPUT_TOKENS,
          tokenCount(body.max_completion_tokens) ?? MAX_OUTPUT_TOKENS,
          MAX_OUTPUT_TOKENS,
        );
        delete body.max_tokens;
        delete body.max_completion_tokens;
        body[limit] = outputTokens;
        if (providers.reasoningEffort !== undefined) body.reasoning_effort = providers.reasoningEffort;
        if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true };
        const sent = providers.send(input, { ...init, redirect: 'error', body: JSON.stringify(body) });
        receipts.push(sent.then(async (response) => receiptOf({
          status: response.status, type: response.headers.get('content-type') ?? '', body: await response.clone().text(),
        })).catch(() => ({ models: [], charge: null, status: null, usage: null })));
        return sent;
      },
    });
    const childEnv = {
      PATH: process.env.PATH,
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, 'config'),
      XDG_DATA_HOME: path.join(root, 'data'),
      XDG_STATE_HOME: path.join(root, 'state'),
      XDG_CACHE_HOME: path.join(root, 'cache'),
      DO_NOT_TRACK: '1',
      PHANTOM_CATALOG_URL: 'off',
      PHANTOM_KEYCHAIN: '0',
      PHANTOM_STATE_DIR: path.join(root, 'phantom'),
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
    };
    const launch = AGENTS.opencode.launch(proxy.url, ['run', '--agent', 'build', '--format', 'json', '--title', title, task.prompt], childEnv, root, token);
    const agentConfig = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!);
    agentConfig.agents = { build: { permissions: [
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'read', resource: task.filename, effect: 'allow' },
      { action: 'edit', resource: task.filename, effect: 'allow' },
    ] } };
    launch.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(agentConfig);
    try {
      await exec(binary, launch.args, { cwd: folder, env: launch.env, timeout: TIME_LIMIT_MS, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
      agentExit = 'completed';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Install OpenCode or pass its executable with --opencode.');
      if ((error as { killed?: boolean }).killed) agentExit = 'timeout';
    }
    await proxy.close();
    proxy = undefined;
    const attempts = await Promise.all(receipts);
    const servedModels = [...new Set(attempts.flatMap((attempt) => attempt.models))];
    const knownCharges = attempts.flatMap((attempt) => attempt.charge === null ? [] : [attempt.charge]);
    const successfulAttempts = attempts.filter(({ status }) => status !== null && status >= 200 && status < 300);
    const complete = agentExit === 'completed' && !capped && !failedResponse && servedModels.length === 1
      && successfulAttempts.length > 0 && successfulAttempts.every(({ models }) => models.length === 1);
    return {
      arm, pickedTier: pick.tier, reason: pick.reason, requestedModel: model, servedModels,
      grade: complete ? gradeTask(folder) : 'unknown',
      providerAttempts: attempts.length, attemptLimitReached: capped, agentExit, attemptStatuses: attempts.map(({ status }) => status),
      attemptUsage: attempts.map(({ models, usage }) => ({ servedModels: models, tokens: usage })),
      costMicroUsd: attempts.length && knownCharges.length === attempts.length ? knownCharges.reduce((total, charge) => total + charge, 0) : null,
      elapsedMs: Math.round(performance.now() - started),
    };
  } finally {
    try {
      await proxy?.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, opencode: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) {
    process.stdout.write(help);
    return;
  }
  const providers = values.config ? providersFor(JSON.parse(readFileSync(values.config, 'utf8')), process.env) : fixtureProviders();
  const binary = values.opencode ?? 'opencode';
  const { stdout } = await exec(binary, ['--version'], { cwd: os.tmpdir(), env: { PATH: process.env.PATH }, timeout: 5000 });
  const version = /\bv?(\d+\.\d+\.\d+(?:[-\w.]*)?)/.exec(stdout)?.[1] ?? null;
  const choiceStarted = performance.now();
  const chosen = await chooseTier(providers.ask);
  const decisionMs = Math.round(performance.now() - choiceStarted);
  const rows = [];
  for (const tier of TIERS) rows.push(await runArm(tier, { tier, reason: 'fixed-model-control' }, providers, binary));
  const routed = await runArm('phantom', chosen, providers, binary);
  rows.push({ ...routed, elapsedMs: routed.elapsedMs + decisionMs });
  const report = {
    schema: 1, task: task.id, snapshotSha256: createHash('sha256').update(snapshot).digest('hex'),
    opencodeVersion: version, inference: values.config ? 'configured' : 'synthetic',
    limits: { providerAttempts: MAX_ATTEMPTS, wallTimeMs: TIME_LIMIT_MS, outputTokensPerRequest: MAX_OUTPUT_TOKENS },
    reasoningEffort: providers.reasoningEffort ?? null,
    costSource: USAGE_SOURCE, phantomDecisionMs: decisionMs, arms: rows,
  };
  process.stdout.write(JSON.stringify(redactSecrets(report, providers.secrets), null, 2) + '\n');
  if (rows.some((row) => row.grade === 'unknown')) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch((error) => {
    const message = error instanceof SyntaxError ? 'The eval config is invalid JSON.'
      : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'The eval config file or OpenCode executable could not be found.'
      : error instanceof Error ? error.message : 'The task eval failed.';
    process.stderr.write(`phantom task eval: ${message}\n`);
    process.exitCode = 1;
  });
}
