import { classifierHistory, editHeader } from '../agents/opencode-edits.mts';
import { typeCheckHistory } from '../agents/type-checks.mts';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { applyEdits, modify } from 'jsonc-parser';
import { CliError } from '../core/errors.mts';
import { VERSION } from '../core/version.mts';
import { OVER_BODY_CAP, loopbackRefusal, readCappedBody, type LoopbackRefusal } from '../core/loopback.mts';
import type { Session } from '../chatgpt/session.mts';
import { CHATGPT_PLAN } from './accounts.mts';
import { shown } from './redact.mts';
import { chatToPlanRequest, chunksToCompletion, classifyPlanError, readPlan, sessionProblem, signInAdvice, type ChatChunk } from './chatgpt-plan.mts';
import { readChatAnswer, type AgentFormat, type AgentRequest, type Json } from './chat-answer.mts';
import { ANTHROPIC_MESSAGES } from './anthropic-messages.mts';
import { RESPONSES } from './responses-api.mts';
import { TIER_NAME, formatTarget, type LocalConfig, type Target, type Tier } from './config.mts';
import { conversationId, signalsOf, taskHasImages, withTaskImagesAsNotes, type Picker, type ReadsImages, type TierPick } from './decide.mts';
import { agentVersion, learningConditions, ProviderReader, profile, type Settings } from './provider-evidence.mts';
import type { Outcome, RequestRecord } from './request-log.mts';
import { MAX_WAIT_MS, pause, retryAfterMs } from './retry-after.mts';
import { isUsageLimit, limitReply } from './limits.mts';
import { KEY_FIX, keyRefusedNote, problemNotice, statusLine, type KeyRefusal } from './status-line.mts';
import { auxiliaryKind, createWorkerResolver, openCodeCheckExit, openCodeRequestKind, requestOrigin, type RequestKind, type WorkerName } from './agent-headers.mts';
import { shellSignal, type createProjectLearning } from './learning.mts';
import type { trackSession } from '../bridge/live.mts';
import type { TraceInput } from './traces.mts';

export type LocalServer = {
  url: string;
  close(): Promise<void>;
};

export type ProviderDispatch = {
  requestId: string;
  workerId: WorkerName;
  kind?: RequestKind;
  shellExit?: ReturnType<typeof openCodeCheckExit>;
};

export type LocalServerOptions = {
  agent?: Settings['agent'];
  task?: import('../agents/task.mts').TaskSession;
  connected?: boolean;
  independent?: boolean;
  opencode?: 'default' | 'edit-signals';
  codexVersion?: string;
  begin?: ReturnType<typeof trackSession>['begin'];
  learning?: ReturnType<typeof createProjectLearning>;
  blocked?: () => string | null;
  pendingChanged?: (count: number) => void;
  policyDenied?: (message: string) => void;
  config: LocalConfig;
  keys: Record<string, string>;
  endpoints: Record<string, string>;
  fetchChatCompletions?: (url: string, init: RequestInit, dispatch: ProviderDispatch) => Promise<Response>;
  picker: Picker;
  record?: (record: RequestRecord, actualTier: Tier) => void;
  warn: (line: string) => void;
  takeSaveProblems?: () => string[];
  targetReadsImages?: (target: Target) => Promise<ReadsImages>;
  chatgpt?: () => Promise<Session>;
  token: string;
  trace?: (input: TraceInput) => void;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
};

type Attempt =
  | { kind: 'pipe' | 'plan'; answer: Response }
  | { kind: 'reply'; status: number; body: string; headers?: Record<string, string>; retry?: true; outcome: Outcome; logStatus: number | null; code?: string; tokens?: RequestRecord['tokens']; advice?: string; evidence?: ProviderReader };

export const LOCAL_MODEL = 'phantom';

/** Answer headers that describe the upstream's connection or encoding, not the answer. fetch has already decoded the body. */
const HOP_BACK = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length']);

function withModel(raw: string, model: string): string {
  return applyEdits(raw, modify(raw, ['model'], model, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function refuseOutsider(res: ServerResponse, refusal: LoopbackRefusal): void {
  switch (refusal) {
    case 'not-loopback':
      return sendJson(res, 403, errorBody('forbidden', 'phantom serves only requests addressed to 127.0.0.1.'));
    case 'from-web-page':
      return sendJson(res, 403, errorBody('forbidden', 'phantom refuses requests from web pages.'));
    case 'no-token':
      return sendJson(res, 401, errorBody('unauthorized', 'This phantom server serves only the agent phantom started it for.'));
    default: {
      const unhandled: never = refusal;
      return unhandled;
    }
  }
}

const errorBody = (type: string, message: string) => ({ error: { type, message } });

const FORMAT_AT: Record<string, AgentFormat | null> = {
  '/v1/chat/completions': null,
  '/v1/messages': ANTHROPIC_MESSAGES,
  '/v1/responses': RESPONSES,
};

function headersOf(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
  return headers;
}

const retryable = (status: number) => status === 429 || status >= 500;

function waitFor(attempt: Attempt): number | null {
  if (attempt.kind === 'plan') return null;
  if (attempt.kind === 'reply' ? !attempt.retry : !retryable(attempt.answer.status)) return null;
  const header = attempt.kind === 'reply' ? attempt.headers?.['retry-after'] : attempt.answer.headers.get('retry-after');
  const ms = retryAfterMs(header);
  return ms !== null && ms > 0 && ms <= MAX_WAIT_MS ? ms : null;
}

function keyRefusalStatus(attempt: Attempt): number | null {
  const status = attempt.kind === 'reply' ? attempt.status : attempt.answer.status;
  return status === 401 || status === 403 ? status : null;
}

function networkCodeOf(err: unknown): string | undefined {
  const code = err instanceof Error ? (err.cause as { code?: unknown } | undefined)?.code : undefined;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : undefined;
}

type Ended = { status: number | null; outcome: Outcome; firstByte: number | null; tokens: RequestRecord['tokens']; code?: string; evidence?: ProviderReader };

type RelayContext = {
  elapsed: () => number;
  capped: boolean;
  res: ServerResponse;
  target: Target;
  signal: AbortSignal;
  firstByte: number;
  received: { sse: boolean };
  headersFor: (status: number, outcome?: Outcome, advice?: string, code?: string) => Record<string, string>;
  keep: (text: string) => void;
  finish: (end: Ended) => void;
};

async function answeredWith(answer: Response): Promise<Extract<Attempt, { kind: 'reply' }>> {
  const body = await answer.text().catch(() => '');
  const headers = Object.fromEntries(['retry-after', 'x-request-id'].flatMap((name) => (answer.headers.has(name) ? [[name, answer.headers.get(name)!]] : [])));
  return { kind: 'reply', status: answer.status, body, headers, outcome: 'upstream-error', logStatus: answer.status };
}

function relayReply(ctx: RelayContext, attempt: Extract<Attempt, { kind: 'reply' }>): void {
  ctx.res.writeHead(attempt.status, { 'content-type': 'application/json', ...attempt.headers, ...ctx.headersFor(attempt.status, attempt.outcome, attempt.advice, attempt.code) });
  ctx.res.end(attempt.body);
  ctx.keep(attempt.body);
  ctx.finish({ status: attempt.logStatus, outcome: attempt.outcome, firstByte: attempt.logStatus === null ? null : ctx.firstByte, tokens: attempt.tokens ?? null, code: attempt.code, evidence: attempt.evidence });
}

async function relayTranslated(ctx: RelayContext, attempt: Attempt, format: AgentFormat, writer: AgentRequest['writer']): Promise<void> {
  const { res, target } = ctx;
  if (attempt.kind === 'reply' || !attempt.answer.ok) {
    const answered = attempt.kind === 'reply' ? attempt : await answeredWith(attempt.answer);
    const advice = attempt.kind === 'reply' ? attempt.advice : undefined;
    res.writeHead(answered.status, { 'content-type': 'application/json', ...answered.headers, ...ctx.headersFor(answered.status, answered.outcome, advice, answered.code) });
    res.end(format.error(answered.status, answered.body));
    ctx.keep(answered.body);
    ctx.finish({ status: answered.logStatus, outcome: answered.outcome, firstByte: answered.logStatus === null ? null : ctx.firstByte, tokens: answered.tokens ?? null, code: answered.code });
    return;
  }
  if (writer.stream) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...ctx.headersFor(200) });
  ctx.received.sse = true;
  const evidence = new ProviderReader(attempt.kind === 'plan' || Boolean(attempt.answer.headers.get('content-type')?.includes('event-stream')), ctx.elapsed);
  const onChunk = (chunk: ChatChunk) => {
    ctx.keep(`data: ${JSON.stringify(chunk)}\n\n`);
    const text = writer.write(chunk);
    if (writer.stream && text) res.write(text);
  };
  const read = attempt.kind === 'plan' ? await observePlan(attempt.answer, target.model, evidence, onChunk)
    : { ...(await readChatAnswer(attempt.answer, onChunk, evidence)), code: undefined };
  const outcome: Outcome = ctx.signal.aborted ? 'client-closed' : read.done ? 'ok' : 'stream-failed';
  const stopped = `Account "${shown(target.account)}" stopped before it finished the answer${read.code ? ` (${read.code})` : ''}.`;
  if (outcome === 'ok') {
    if (!writer.stream) res.writeHead(200, { 'content-type': 'application/json', ...ctx.headersFor(200) });
    res.end(writer.end());
  } else if (outcome === 'client-closed') {
    res.destroy();
  } else if (writer.stream) {
    res.end(writer.fail(stopped));
  } else {
    res.writeHead(502, { 'content-type': 'application/json', ...ctx.headersFor(502, outcome, undefined, read.code) });
    res.end(format.error(502, JSON.stringify(errorBody('upstream_failed', stopped))));
  }
  ctx.finish({ status: attempt.answer.status, outcome, firstByte: ctx.firstByte, tokens: read.tokens, code: read.code, evidence });
}

async function relayAnswer(ctx: RelayContext, answer: Response): Promise<void> {
  const { res } = ctx;
  const back: Record<string, string> = {};
  answer.headers.forEach((value, name) => {
    if (!HOP_BACK.has(name.toLowerCase())) back[name] = value;
  });
  res.writeHead(answer.status, { ...back, ...ctx.headersFor(answer.status) });
  ctx.received.sse = (answer.headers.get('content-type') ?? '').includes('event-stream');
  const usage = new ProviderReader(ctx.received.sse, ctx.elapsed);
  const decoder = new TextDecoder();
  let broke = false;
  try {
    if (answer.body) {
      for await (const chunk of answer.body as unknown as AsyncIterable<Uint8Array>) {
        res.write(chunk);
        const text = decoder.decode(chunk, { stream: true });
        usage.feed(text);
        ctx.keep(text);
      }
    }
  } catch {
    broke = true;
  }
  const whole = !broke || usage.sawDone;
  const outcome: Outcome = whole ? (answer.ok ? 'ok' : 'upstream-error') : ctx.signal.aborted ? 'client-closed' : 'stream-failed';
  if (outcome === 'stream-failed') res.destroy();
  else res.end();
  usage.done();
  const reliable = !usage.inconsistent && (!ctx.capped || (!usage.unpricedService && !usage.incomplete && (!ctx.received.sse || usage.sawDone)));
  ctx.finish({ status: answer.status, outcome, firstByte: ctx.firstByte, tokens: reliable ? usage.usage : null, evidence: usage });
}

async function observePlan(answer: Response, model: string, evidence: ProviderReader, onChunk: (chunk: ChatChunk) => void) {
  const result = await readPlan(answer, model, chunk => {
    evidence.observe(chunk, true);
    onChunk(chunk);
  }, model => evidence.identify(model));
  evidence.sawDone = result.done;
  return result;
}

async function relayPlan(ctx: RelayContext, answer: Response, wantsUsage: boolean): Promise<void> {
  const { res } = ctx;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...ctx.headersFor(200) });
  ctx.received.sse = true;
  const evidence = new ProviderReader(true, ctx.elapsed);
  const { done, code, tokens } = await observePlan(answer, ctx.target.model, evidence, (chunk) => {
    const event = `data: ${JSON.stringify(chunk)}\n\n`;
    if (!chunk.usage || wantsUsage) res.write(event);
    ctx.keep(event);
  });
  const outcome: Outcome = ctx.signal.aborted ? 'client-closed' : done ? 'ok' : 'stream-failed';
  if (outcome === 'ok') res.end('data: [DONE]\n\n');
  else res.destroy();
  ctx.finish({ status: answer.status, outcome, firstByte: ctx.firstByte, tokens, code, evidence });
}

const wantsUsage = (options: unknown): boolean => typeof options === 'object' && options !== null && (options as { include_usage?: unknown }).include_usage === true;

export async function startLocalServer(opts: LocalServerOptions): Promise<LocalServer> {
  const { config, keys, endpoints } = opts;
  const token = Buffer.from(opts.token);
  const resolveWorker = createWorkerResolver(opts);
  const run = `run_${randomBytes(4).toString('hex')}`;
  let port = 0;
  const inFlight = new Set<Promise<void>>();
  let pending = 0;

  async function tryKeyAccount(target: Target, raw: string, accept: string | undefined, signal: AbortSignal, dispatch: ProviderDispatch, cappedBody?: string): Promise<Attempt> {
    let answer: Response;
    try {
      const url = endpoints[formatTarget(target)];
      const init = {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: accept ?? 'application/json', 'user-agent': `phantom-local/${VERSION}`, authorization: `Bearer ${keys[target.account]}` },
        body: cappedBody ?? withModel(raw, target.model),
        ...(cappedBody && { redirect: 'error' as const }),
        signal,
      };
      answer = await (opts.fetchChatCompletions ? opts.fetchChatCompletions(url, init, dispatch) : fetch(url, init));
    } catch (err) {
      return unreachable(target, err);
    }
    return { kind: 'pipe', answer };
  }

  async function tryPlan(target: Target, body: Record<string, unknown>, signal: AbortSignal, session: Session, elapsed: () => number): Promise<Attempt> {
    if (session.kind !== 'signed-in') {
      const reply = JSON.stringify(errorBody('chatgpt_not_signed_in', sessionProblem(session)));
      return { kind: 'reply', status: 503, body: reply, outcome: 'not-signed-in', logStatus: null };
    }
    let answer: Response;
    try {
      answer = await fetch(CHATGPT_PLAN.responsesUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', 'user-agent': `phantom-local/${VERSION}`, authorization: `Bearer ${session.account.access_token}` },
        body: JSON.stringify(chatToPlanRequest(body, target.model)),
        signal,
      });
    } catch (err) {
      return unreachable(target, err);
    }
    if (answer.ok && body.stream === true) return { kind: 'plan', answer };
    if (answer.ok) return readWholePlan(target, answer, elapsed);
    const text = await answer.text().catch(() => '');
    const error = classifyPlanError(answer.status, text);
    const headers = Object.fromEntries(['retry-after', 'x-request-id'].flatMap((name) => (answer.headers.has(name) ? [[name, answer.headers.get(name)!]] : [])));
    const attempt: Attempt = { kind: 'reply', status: answer.status, body: text, headers, outcome: 'upstream-error', logStatus: answer.status, ...(error.code && { code: error.code }) };
    if (error.kind === 'next-entry' || error.kind === 'refused') return { ...attempt, retry: true };
    if (error.kind !== 'sign-in') return attempt;
    const advice = signInAdvice(error);
    opts.warn(advice);
    return { ...attempt, advice };
  }

  async function readWholePlan(target: Target, answer: Response, elapsed: () => number): Promise<Attempt> {
    const chunks: ChatChunk[] = [];
    const evidence = new ProviderReader(true, elapsed);
    const { done, code, tokens } = await observePlan(answer, target.model, evidence, (chunk) => chunks.push(chunk));
    if (done) return { kind: 'reply', status: 200, body: JSON.stringify(chunksToCompletion(chunks)), outcome: 'ok', logStatus: 200, tokens, evidence };
    const reply = JSON.stringify(errorBody('upstream_failed', `The ChatGPT plan stopped before it finished the answer${code ? ` (${code})` : ''}.`));
    return { kind: 'reply', status: 502, body: reply, outcome: 'stream-failed', logStatus: answer.status, tokens, evidence, ...(code && { code }) };
  }

  function unreachable(target: Target, err: unknown): Attempt {
    const code = networkCodeOf(err);
    const reason = code ?? (err instanceof Error ? err.name : 'Error');
    const body = JSON.stringify(errorBody('upstream_unreachable', `phantom could not reach account "${shown(target.account)}" (${reason}).`));
    return { kind: 'reply', status: 502, body, outcome: 'unreachable', logStatus: null, ...(code && { code }) };
  }

  async function chat(req: IncomingMessage, res: ServerResponse, format: AgentFormat | null) {
    const round = opts.task?.recovery?.round();
    const sameRound = () => round !== null && round === opts.task?.recovery?.round();
    const arrived = performance.now();
    const at = new Date().toISOString();
    const msSince = (start: number) => Math.round(performance.now() - start);
    const id = `r_${randomBytes(4).toString('hex')}`;
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    const refuse = (status: number, type: string, message: string) => {
      const reply = errorBody(type, message);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(format ? format.error(status, JSON.stringify(reply)) : JSON.stringify(reply));
    };
    const refusePolicy = (code: string, message: string) => {
      opts.policyDenied?.(message);
      if (format !== RESPONSES) return refuse(403, code, message);
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(message);
    };
    const block = opts.blocked?.();
    if (block) return refusePolicy('routing_blocked', block);
    const refuseRound = () => refusePolicy('task_round', 'This request arrived outside the active task attempt.');
    const refuseLimit = () => refusePolicy('task_limit', 'PHANTOM reached your task limit.');
    const bytes = await readCappedBody(req);
    if (!sameRound()) return refuseRound();
    if (opts.task && !opts.task.mayRoute()) return refuseLimit();
    if (bytes === OVER_BODY_CAP) return refuse(413, 'request_too_large', 'phantom takes a request body of up to 32 MB.');
    let agentBody: Json;
    try {
      agentBody = JSON.parse(bytes.toString('utf8'));
      if (!agentBody || typeof agentBody !== 'object' || Array.isArray(agentBody)) throw new TypeError();
    } catch {
      return refuse(400, 'invalid_request_error', 'The request body must be a JSON object.');
    }
    const translated: AgentRequest | null = format ? format.request(agentBody) : null;
    const body: { messages?: unknown; tools?: unknown; stream?: unknown; stream_options?: unknown } = translated ? translated.chat : agentBody;
    const raw = translated ? JSON.stringify(translated.chat) : bytes.toString('utf8');
    const headers = headersOf(req);
    const version = agentVersion(opts.agent, headers.get('user-agent'), opts.codexVersion);
    const worker = resolveWorker(headers, version);
    const independent = Boolean(opts.independent);
    const openCodeKind = opts.opencode ? openCodeRequestKind(headers) : undefined;
    const kind = openCodeKind ?? auxiliaryKind(opts.agent, worker, headers, version);
    const origin = opts.agent || opts.opencode ? requestOrigin(worker, kind) : undefined;
    const requestedTier = opts.task?.recovery?.requestedTier;
    if (requestedTier && !kind) return refusePolicy('task_retry', 'PHANTOM could not identify this request during the retry.');
    const retryTier = kind === 'primary' && worker === 'Main' ? requestedTier : undefined;
    if (kind === 'primary' && worker === 'Main' && opts.task?.recovery &&
        !opts.task.recovery.observe(headers.get('x-opencode-session-id'))) {
      return refusePolicy('task_session', 'PHANTOM could not confirm the original OpenCode session.');
    }
    const check = kind === 'primary' ? openCodeCheckExit(headers) : undefined;
    const convo = conversationId(headers, body.messages, worker, kind);
    const stopped = opts.blocked?.();
    if (stopped) return refusePolicy('routing_blocked', stopped);
    const executionSettings = (target: Target, body: Json, model = target.model): Settings => {
      const { provider } = config.accounts[target.account];
      const endpoint = provider === CHATGPT_PLAN.provider ? CHATGPT_PLAN.responsesUrl : endpoints[formatTarget(target)];
      return { agent: opts.agent, agentVersion: version, role: origin?.role, model, provider, endpoint, body };
    };
    const learning = (!kind || kind === 'primary') && (worker === 'Main' || (worker !== 'Helpers' && independent))
      ? opts.learning?.observe(convo, body.messages, shellSignal(opts.agent, version, agentBody, headers, check),
        learningConditions(executionSettings(config.tiers.standard, body)))
      : undefined;
    const adjustment = learning?.adjustment;
    const sensitivity = adjustment ? 'conservative' : config.sensitivity;
    const activity = opts.begin?.(worker, adjustment);
    if (activity) res.once('close', () => activity.cancel());
    const pendingChanged = opts.pendingChanged;
    if (pendingChanged) {
      pendingChanged(++pending);
      res.once('close', () => pendingChanged(--pending));
    }
    const decideStart = performance.now();
    let pick: TierPick;
    let failedEdits = 0;
    const history = opts.opencode === 'edit-signals' && kind === 'primary'
      ? classifierHistory(body.messages, headers.get(editHeader), () => failedEdits++)
      : null;
    const types = opts.task?.contract && kind === 'primary' && Array.isArray(body.messages)
      ? typeCheckHistory(history ?? body.messages, check) : undefined;
    try {
      pick = await opts.picker(headers, types?.messages ?? history ?? body.messages, { worker, independent, sensitivity, ...(kind && { kind }), ...(retryTier && { retryTier }) });
      if (retryTier && pick.tier !== retryTier) return refusePolicy('task_retry', 'The requested retry tier is unavailable for this request.');
    } catch (error) {
      if (error instanceof CliError && error.code === 'routing_blocked') return refusePolicy(error.code, error.message);
      throw error;
    }
    const decide = msSince(decideStart);
    let tier: Tier = pick.tier;
    let target = config.tiers[tier];
    let account = config.accounts[target.account];
    let keyRefusedBy: KeyRefusal | undefined;
    const headersFor = (status: number, imagesLeftOut: boolean, outcome?: Outcome, advice?: string, code?: string): Record<string, string> => {
      const answered = { pick: { ...pick, tier }, account: target.account, model: target.model, status, outcome, advice, code, saveProblems: opts.takeSaveProblems?.(), imagesLeftOut, keyRefusedBy };
      const notice = problemNotice(answered);
      return {
        'x-phantom-local-tier': pick.tier,
        'x-phantom-local-reason': pick.reason,
        'x-phantom-local-request-id': id,
        'x-phantom-local-status': statusLine(answered),
        ...(notice && { 'x-phantom-local-notice': notice }),
      };
    };
    const received = { sse: false, parts: [] as string[] };
    const keep = (text: string) => {
      if (opts.trace) received.parts.push(text);
    };

    let dispatch: { sequence: number; started: number; decisionMs: number; model: string } | undefined;
    let firstDispatch = true;
    let providerStarted = arrived;
    const elapsed = () => msSince(providerStarted);
    let settings: Settings | undefined;
    const prior: NonNullable<RequestRecord['priorAttempts']> = [];
    const requestRecord = (end: Ended): RequestRecord => {
      return {
        v: 2,
        at,
        id,
        run,
        ...(origin && { origin }),
        phantom: VERSION,
        sensitivity,
        conversation: convo ? `c_${convo.slice(2, 10)}` : null,
        messages: Array.isArray(body.messages) ? body.messages.length : 0,
        stream: agentBody.stream === true,
        picked: pick.tier,
        reason: pick.reason,
        ...(pick.heldRequests !== undefined && { held_requests: pick.heldRequests }),
        ...(pick.noTier && { because: pick.noTier.cause }),
        account: target.account,
        model: dispatch?.model ?? target.model,
        ...(end.code && { code: end.code }),
        status: end.status,
        outcome: end.outcome,
        ms: { decide, first_byte: end.firstByte, total: msSince(arrived) },
        tokens: end.tokens,
        signals: signalsOf(body.messages, body.tools),
        ...(settings && { execution: profile(settings, end.evidence, end.outcome, elapsed()) }),
        ...(prior.length && { priorAttempts: prior.slice() }),
      };
    };
    const finishAttempt = (end: Ended, record: RequestRecord) => {
      if (!dispatch || !opts.task) return;
      const { sequence, started, decisionMs } = dispatch;
      dispatch = undefined;
      const firstByte = end.firstByte === null ? null : Math.max(0, end.firstByte - Math.round(started - arrived));
      const ms = { decide: decisionMs, first_byte: firstByte, total: msSince(started) };
      opts.task.record(sequence, { ...record, ms }, tier, worker, openCodeKind, account.provider, history ? failedEdits : null, end.evidence?.observedModel, types?.typeCheck);
    };
    const finishIntermediate = (status: number) => {
      const end: Ended = { status, outcome: 'upstream-error', firstByte: msSince(arrived), tokens: null };
      const record = requestRecord(end);
      finishAttempt(end, record);
      prior.push({ status, target: tier, elapsedMs: elapsed(), execution: record.execution });
    };
    const finish = (end: Ended) => {
      const record = requestRecord(end);
      activity?.finish(record, tier);
      const execution = record.execution;
      learning?.completed(tier, record.outcome, execution && execution.visibility !== 'insufficient' && !prior.length
        ? execution.conditions : null);
      opts.record?.(record, tier);
      finishAttempt(end, record);
      opts.trace?.({ record, tiers: config.tiers, request: body, received: { sse: received.sse, text: received.parts.join('') } });
    };
    const noAnswer = (outcome: Outcome) => ({ status: null, outcome, firstByte: null, tokens: null });

    if (abort.signal.aborted) return finish(noAnswer('client-closed'));

    const accept = typeof req.headers.accept === 'string' ? req.headers.accept : undefined;
    const hasImages = taskHasImages(body.messages);

    function send(attempt: Attempt, imagesLeftOut: boolean) {
      const ctx: RelayContext = {
        capped: Boolean(opts.task?.quote),
        elapsed,
        res,
        target,
        signal: abort.signal,
        firstByte: msSince(arrived),
        received,
        headersFor: (status, outcome, advice, code) => headersFor(status, imagesLeftOut, outcome, advice, code),
        keep,
        finish,
      };
      if (format && translated) return relayTranslated(ctx, attempt, format, translated.writer);
      if (attempt.kind === 'reply') return relayReply(ctx, attempt);
      if (attempt.kind === 'plan') return relayPlan(ctx, attempt.answer, wantsUsage(body.stream_options));
      return relayAnswer(ctx, attempt.answer);
    }

    let retried = false;
    for (;;) {
      const imagesLeftOut = hasImages && Array.isArray(body.messages) && (await opts.targetReadsImages?.(target)) === false;
      const sentBody = imagesLeftOut ? { ...body, messages: withTaskImagesAsNotes(body.messages as unknown[]) } : body;
      const isChatGptPlan = account.provider === CHATGPT_PLAN.provider;
      const planSession: Session | undefined = isChatGptPlan ? (await opts.chatgpt?.()) ?? { kind: 'signed-out' } : undefined;
      if (abort.signal.aborted) return finish(noAnswer('client-closed'));
      const blocked = opts.blocked?.();
      if (blocked) return refusePolicy('routing_blocked', blocked);
      if (!sameRound()) return refuseRound();
      const quote = opts.task?.quote?.(account.provider, target.model, endpoints[formatTarget(target)], sentBody);
      if (opts.task && (!planSession || planSession.kind === 'signed-in')) {
        const sequence = opts.task.admit(quote);
        if (sequence === null) return refuseLimit();
        dispatch = { sequence, started: performance.now(), decisionMs: firstDispatch ? decide : 0, model: quote?.rate.snapshot ?? target.model };
        firstDispatch = false;
      }
      activity?.selected(tier, target.model, target.account);
      settings = executionSettings(target, quote ? JSON.parse(quote.body) : sentBody, dispatch?.model);
      providerStarted = performance.now();
      const attempt = await inPlainWords(planSession
        ? await tryPlan(target, sentBody, abort.signal, planSession, elapsed)
        : await tryKeyAccount(target, imagesLeftOut ? JSON.stringify(sentBody) : raw, accept, abort.signal, {
          requestId: id, workerId: worker, kind, shellExit: check,
        }, quote?.body));
      if (abort.signal.aborted) {
        if (attempt.kind !== 'reply') await attempt.answer.body?.cancel().catch(() => {});
        return finish(noAnswer('client-closed'));
      }
      const refusedStatus = keyRefusalStatus(attempt);
      const otherTier: Tier = tier === 'standard' ? 'frontier' : 'standard';
      const other = config.tiers[otherTier];
      if (!retryTier && !opts.connected && refusedStatus !== null && (keyRefusedBy || other.account !== target.account)) {
        if (attempt.kind !== 'reply') await attempt.answer.body?.cancel().catch(() => {});
        const refusal: KeyRefusal = { account: target.account, tier, status: refusedStatus };
        if (keyRefusedBy) {
          const message = `Both tiers' accounts refused their keys: ${[keyRefusedBy, refusal].map((r) => `${TIER_NAME[r.tier]}'s account "${shown(r.account)}" answered ${r.status}`).join(' and ')}. ${KEY_FIX}`;
          keyRefusedBy = undefined;
          opts.warn(message);
          const reply = JSON.stringify(errorBody('keys_refused', message));
          return send({ kind: 'reply', status: refusedStatus, body: reply, outcome: 'upstream-error', logStatus: refusedStatus, advice: message }, imagesLeftOut);
        }
        finishIntermediate(refusedStatus);
        keyRefusedBy = refusal;
        tier = otherTier;
        target = other;
        account = config.accounts[other.account];
        continue;
      }
      if (keyRefusedBy) opts.warn(keyRefusedNote(keyRefusedBy, target.account));
      const ms = retried ? null : waitFor(attempt);
      if (ms === null) return send(attempt, imagesLeftOut);
      retried = true;
      finishIntermediate(attempt.kind === 'reply' ? attempt.status : attempt.answer.status);
      if (attempt.kind !== 'reply') await attempt.answer.body?.cancel().catch(() => {});
      await (opts.wait ?? pause)(ms, abort.signal);
      if (abort.signal.aborted) return finish(noAnswer('client-closed'));
    }

    async function inPlainWords(attempt: Attempt): Promise<Attempt> {
      const status = attempt.kind === 'reply' ? attempt.status : attempt.answer.status;
      const atLimit = status === 429 || (attempt.kind === 'reply' && isUsageLimit(attempt.code));
      if (!atLimit) return attempt;
      const answered = attempt.kind === 'reply' ? attempt : await answeredWith(attempt.answer);
      const retryAfter = answered.headers?.['retry-after'] ?? null;
      const limit = limitReply({ tier, account: target.account, provider: account.provider }, { text: answered.body, retryAfter, code: answered.code });
      return { ...answered, status: 429, body: limit.body, retry: true, advice: limit.advice, ...(limit.code && { code: limit.code }) };
    }

  }

  const server = createServer((req, res) => {
    const refusal = loopbackRefusal(req, port, token);
    if (refusal) return refuseOutsider(res, refusal);
    const path = new URL(req.url ?? '/', 'http://x').pathname.replace(/\/+$/, '');
    if (req.method === 'GET' && path === '/v1/models') {
      return sendJson(res, 200, { object: 'list', data: [{ id: LOCAL_MODEL, object: 'model', created: 0, owned_by: 'phantom' }] });
    }
    if (req.method === 'POST' && Object.hasOwn(FORMAT_AT, path)) {
      const handled = chat(req, res, FORMAT_AT[path])
        .catch((err: unknown) => {
          const why = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
          opts.warn(`phantom failed on a request (${why}).`);
          if (!res.headersSent) sendJson(res, 500, errorBody('server_error', `phantom failed on this request (${why}).`));
          else res.end();
        })
        .finally(() => inFlight.delete(handled));
      inFlight.add(handled);
      return;
    }
    sendJson(res, 404, errorBody('not_found', 'phantom serves POST /v1/chat/completions, /v1/messages and /v1/responses, and GET /v1/models.'));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all(inFlight);
    },
  };
}
