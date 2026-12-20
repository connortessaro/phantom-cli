import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { AGENTS } from '../src/agents/command.mts';
import { CliError } from '../src/core/errors.mts';
import { runToken } from '../src/core/loopback.mts';
import { isObject } from '../src/local/chat-answer.mts';
import { TIERS, formatTarget, type LocalConfig, type Tier } from '../src/local/config.mts';
import { phantomPicker, type AskForTier, type Picker, type TierPick } from '../src/local/decide.mts';
import { latestCheck } from '../src/local/learning.mts';
import { redactSecrets } from '../src/local/redact.mts';
import type { RequestRecord } from '../src/local/request-log.mts';
import { startLocalServer, type ProviderDispatch } from '../src/local/server.mts';
import { fixtureProvider, gradeTask, snapshot, task } from './task-eval-fixture.mts';
import { classifierHistory, editHeader, editObserver } from './task-eval-edits.mts';

const exec = promisify(execFile);
const MAX_ATTEMPTS = 6;
const TIME_LIMIT_MS = 60_000;
const MAX_OUTPUT_TOKENS = 2048;
const USAGE_SOURCE = 'provider-reported';
const MODEL_ID = /^[\w@][\w@.\/:+-]{0,199}$/;
const REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const title = 'PHANTOM task evaluation';

const help = `Usage
  pnpm eval:task [--dynamic] [--opencode <binary>]
  pnpm eval:task --config <file> [--dynamic] [--opencode <binary>]

The default runs OpenCode with synthetic inference and one tier choice for the task.
Use --dynamic to route each step and report each provider attempt alongside the fixed controls.
Add --edit-signals to mark edits that OpenCode reports as failed in the classifier input only.
This can make more classifier calls. The classifier must return x-phantom-held-requests (0–8).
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
type Evaluation = { mode: 'dynamic'; editSignals: boolean } | { mode: 'once'; choice: TierPick; decisionMs: number };
type Attempt = Omit<ProviderDispatch, 'shellExit'> & {
  messagesDigest: string;
  receipt: Receipt;
  elapsedMs: number;
  priorCheckExitCode: number | null;
};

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
    if (!isObject(value) || typeof value.model !== 'string' || !MODEL_ID.test(value.model.trim())) throw new Error(`Provide the ${tier} model ID.`);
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
    const held = response.headers.get('x-phantom-held-requests');
    return { tier: result.tier, reason: result.reason, ...(held !== null && /^[0-8]$/.test(held) && { heldRequests: Number(held) }) };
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
    if (typeof value.model === 'string' && MODEL_ID.test(value.model)) models.add(value.model);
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

function fixtureProviders(dynamic: boolean): Providers {
  return {
    models: {
      standard: { model: 'fixture-standard', url: 'http://127.0.0.1/fixture' },
      frontier: { model: 'fixture-frontier', url: 'http://127.0.0.1/fixture' },
    },
    secrets: [],
    send: (input, init) => fixtureProvider(input, init, dynamic),
    ask: async (messages, _session, _sensitivity, held = 0) => {
      if (!dynamic) return { tier: 'frontier', reason: 'fixture:choose-frontier' };
      if (held) return { tier: 'frontier', reason: 'fixture:held', heldRequests: held - 1 };
      return messages.some((message) => isObject(message) && message.role === 'tool')
        ? { tier: 'frontier', reason: 'fixture:handoff', heldRequests: 2 }
        : { tier: 'standard', reason: 'fixture:start', heldRequests: 0 };
    },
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

function attemptTrace(arm: Arm, attempts: Attempt[], records: Map<string, RequestRecord>) {
  const steps = new Map<string, string>();
  const requests = new Set<string>();
  return attempts.map(({ requestId, workerId, kind, priorCheckExitCode, messagesDigest, receipt, elapsedMs }, index) => {
    const record = records.get(requestId);
    if (!record) throw new Error('A provider attempt has no matching routing decision.');
    const key = JSON.stringify([workerId, kind, record.conversation, messagesDigest]);
    const retriedStep = steps.get(key);
    const stepId = retriedStep ?? `step-${steps.size + 1}`;
    steps.set(key, stepId);
    const decisionMs = requests.has(requestId) ? 0 : record.ms.decide;
    requests.add(requestId);
    return {
      attemptId: `${arm}-${index + 1}`, requestId, workerId, stepId, kind: kind ?? null,
      tier: record.picked, reason: record.reason, heldRequests: record.held_requests ?? null, decisionMs,
      requestedModel: record.model, servedModels: receipt.models, status: receipt.status,
      costMicroUsd: receipt.charge, usage: receipt.usage, elapsedMs,
      toolCalls: record.signals.tool_calls, recentToolErrors: record.signals.tool_errors_last_turn,
      priorCheckExitCode: retriedStep ? null : priorCheckExitCode,
    };
  });
}

async function runArm(arm: Arm, evaluation: Evaluation, providers: Providers, binary: string) {
  const started = performance.now();
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'phantom-task-eval-')));
  const folder = path.join(root, 'project');
  const fixed = arm !== 'phantom' ? { tier: arm, reason: 'fixed-model-control' }
    : evaluation.mode === 'once' ? evaluation.choice : null;
  const target = (tier: Tier) => ({ account: tier, model: providers.models[tier].model });
  const config: LocalConfig = {
    tiers: { standard: target('standard'), frontier: target('frontier') },
    accounts: Object.fromEntries(TIERS.map((tier) => [tier, { provider: 'eval', host: null, signIn: null }])),
    improveAiModel: false, log: false, sensitivity: 'balanced',
  };
  const token = runToken();
  const receipts: Promise<Attempt>[] = [];
  const records = new Map<string, RequestRecord>();
  let capped = false;
  let classifierFailed = false;
  const observeEdits = arm === 'phantom' && evaluation.mode === 'dynamic' && evaluation.editSignals;
  const failedEdits = new Set<string>();
  const dynamic = phantomPicker({
    askForTier: async (...args) => {
      const answer = await providers.ask(...args);
      if (answer.heldRequests === undefined) throw new Error('The classifier omitted a valid hold count.');
      return answer;
    },
    warn: () => {},
  });
  const picker: Picker = async (headers, messages, scope) => {
    if (fixed) return fixed;
    const history = observeEdits ? classifierHistory(messages, headers.get(editHeader),
      id => failedEdits.add(JSON.stringify([scope?.worker, id]))) : messages;
    if (observeEdits && history === null) {
      classifierFailed = true;
      throw new CliError('The eval did not receive valid OpenCode edit signals.', 'routing_blocked');
    }
    const pick = await dynamic(headers, history, scope);
    if (pick.noTier) {
      classifierFailed = true;
      throw new CliError('The eval classifier returned no usable tier or hold count.', 'routing_blocked');
    }
    return pick;
  };
  let proxy: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  let agentExit: 'completed' | 'timeout' | 'error' = 'error';
  try {
    mkdirSync(folder);
    writeFileSync(path.join(folder, task.filename), snapshot, { mode: 0o600 });
    proxy = await startLocalServer({
      config, endpoints: Object.fromEntries(TIERS.map((tier) => [formatTarget(config.tiers[tier]), providers.models[tier].url])),
      keys: Object.fromEntries(TIERS.map((tier) => [tier, providers.models[tier].key ?? 'fixture-key'])),
      token, connected: true, opencode: true, independent: true, picker, warn: () => {},
      record: (record) => { records.set(record.id, record); },
      fetchChatCompletions: async (input, init, { shellExit, ...dispatch }) => {
        if (receipts.length >= MAX_ATTEMPTS) {
          capped = true;
          return Response.json({ error: { message: 'The eval reached its provider attempt limit.' } }, { status: 400 });
        }
        const body = JSON.parse(String(init.body));
        const usesOpenAIEndpoint = new URL(input).hostname === 'api.openai.com';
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
        const messagesDigest = createHash('sha256').update(JSON.stringify(body.messages ?? null)).digest('hex');
        const priorCheckExitCode = shellExit ? latestCheck(body.messages, shellExit)?.shellExitCode ?? null : null;
        const sentAt = performance.now();
        const sent = providers.send(input, { ...init, redirect: 'error', body: JSON.stringify(body) });
        receipts.push(sent.then(async (response) => receiptOf({
          status: response.status, type: response.headers.get('content-type') ?? '', body: await response.clone().text(),
        })).catch(() => ({ models: [], charge: null, status: null, usage: null })).then((receipt) => ({
          ...dispatch, priorCheckExitCode, messagesDigest, receipt, elapsedMs: Math.round(performance.now() - sentAt),
        })));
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
    if (observeEdits) agentConfig.plugins.push(editObserver(root, agentConfig.model.split('/')[0]));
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
    const dispatches = await Promise.all(receipts);
    const attempts = dispatches.map(({ receipt }) => receipt);
    const total = attempts.reduce((sum, attempt) => sum + (attempt.charge ?? 0), 0);
    const result = {
      arm, providerAttempts: attempts.length, attemptLimitReached: capped, agentExit,
      costMicroUsd: attempts.length && attempts.every(({ charge }) => charge !== null) && Number.isSafeInteger(total) ? total : null,
      elapsedMs: Math.round(performance.now() - started),
    };
    const failedResponse = [...records.values()].some(({ outcome }) => outcome !== 'ok');
    if (evaluation.mode === 'dynamic') return {
      ...result, failedResponse, classifierFailed, attempts: attemptTrace(arm, dispatches, records),
      matchedEditFailures: observeEdits && !classifierFailed ? failedEdits.size : null,
      grade: attempts.length ? gradeTask(folder) : 'unknown',
    };
    const pick = fixed ?? evaluation.choice;
    const servedModels = [...new Set(attempts.flatMap((attempt) => attempt.models))];
    const successfulAttempts = attempts.filter(({ status }) => status !== null && status >= 200 && status < 300);
    const complete = agentExit === 'completed' && !capped && !failedResponse && servedModels.length === 1
      && successfulAttempts.length > 0 && successfulAttempts.every(({ models }) => models.length === 1);
    return {
      ...result, pickedTier: pick.tier, reason: pick.reason, requestedModel: providers.models[pick.tier].model, servedModels,
      grade: complete ? gradeTask(folder) : 'unknown',
      attemptStatuses: attempts.map(({ status }) => status),
      attemptUsage: attempts.map(({ models, usage }) => ({ servedModels: models, tokens: usage })),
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
  const { values } = parseArgs({ options: {
    config: { type: 'string' }, opencode: { type: 'string' }, help: { type: 'boolean' },
    dynamic: { type: 'boolean' }, 'edit-signals': { type: 'boolean' },
  } });
  if (values.help) {
    process.stdout.write(help);
    return;
  }
  if (values['edit-signals'] && !values.dynamic) throw new Error('--edit-signals requires --dynamic.');
  const providers = values.config ? providersFor(JSON.parse(readFileSync(values.config, 'utf8')), process.env) : fixtureProviders(Boolean(values.dynamic));
  const binary = values.opencode ?? 'opencode';
  const { stdout } = await exec(binary, ['--version'], { cwd: os.tmpdir(), env: { PATH: process.env.PATH }, timeout: 5000 });
  const version = /\bv?(\d+\.\d+\.\d+(?:[-\w.]*)?)/.exec(stdout)?.[1] ?? null;
  const choiceStarted = performance.now();
  const evaluation: Evaluation = values.dynamic ? { mode: 'dynamic', editSignals: Boolean(values['edit-signals']) }
    : { mode: 'once', choice: await chooseTier(providers.ask), decisionMs: Math.round(performance.now() - choiceStarted) };
  const rows = [];
  for (const tier of TIERS) rows.push(await runArm(tier, evaluation, providers, binary));
  const routed = await runArm('phantom', evaluation, providers, binary);
  rows.push({ ...routed, elapsedMs: routed.elapsedMs + (evaluation.mode === 'once' ? evaluation.decisionMs : 0) });
  const report = {
    ...(evaluation.mode === 'once' ? { schema: 1, phantomDecisionMs: evaluation.decisionMs }
      : { schema: 2, runId: randomUUID(), editSignals: evaluation.editSignals }),
    task: task.id, snapshotSha256: createHash('sha256').update(snapshot).digest('hex'),
    opencodeVersion: version, inference: values.config ? 'configured' : 'synthetic',
    limits: { providerAttempts: MAX_ATTEMPTS, wallTimeMs: TIME_LIMIT_MS, outputTokensPerRequest: MAX_OUTPUT_TOKENS },
    reasoningEffort: providers.reasoningEffort ?? null,
    costSource: USAGE_SOURCE, arms: rows,
  };
  process.stdout.write(JSON.stringify(redactSecrets(report, providers.secrets), null, 2) + '\n');
  if (rows.some((row) => row.grade === 'unknown' || ('attempts' in row &&
    (row.classifierFailed || row.failedResponse || row.attemptLimitReached || row.agentExit !== 'completed')))) process.exitCode = 1;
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
