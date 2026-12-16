// docs: The server phantom on this computer runs on 127.0.0.1: OpenAI Chat Completions in (and Claude Code's Anthropic Messages at /v1/messages and Codex's Responses at /v1/responses, which anthropic-messages.mts and responses-api.mts turn into Chat Completions first and whose answer goes back in the agent's own format; their trace holds the Chat Completions body and answer), phantom picks a tier, and the request goes straight to the account local.json names for it: a key account gets the body with only `model` changed (and, when that model can't read images, the task's images turned into a note), at the Chat Completions URL `endpoints` names for the target, with its key as a Bearer header, a Phantom AI account gets it at Phantom's /v1/chat/completions on the `phantom login` key, the ChatGPT plan gets it translated to the Responses API on the `phantom settings chatgpt login` token. Streams the answer back as it arrives, can retry the selected model once after a valid `Retry-After` up to a minute, tells the agent in plain words when an account is at its limit and when it comes back (limits.mts; it never moves the tier to another account), and for each request prints one line and hands a record with its timings to the request log, with no message text, key or header. A Phantom AI answer has no deadline of its own (the agent's hang-up ends it), and a throw in a request warns and answers 500 naming the error, or ends the answer when it has already begun. Each answer's headers also carry the line pi's footer shows and, when something went wrong, a warning (status-line.mts). While Improve AI model is on, it also hands over the agent's body and the text the agent received, for traces.mts. It serves only requests that carry the agent run's token
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { applyEdits, modify } from 'jsonc-parser';
import { VERSION } from '../core/version.mts';
import { OVER_BODY_CAP, loopbackRefusal, readCappedBody, type LoopbackRefusal } from '../core/loopback.mts';
import type { Session } from '../chatgpt/session.mts';
import { CHATGPT_PLAN, PHANTOM_AI } from './accounts.mts';
import { apiBase } from '../core/request.mts';
import { CliError } from '../core/errors.mts';
import { shown } from './keys.mts';
import { chatToPlanRequest, chunksToCompletion, classifyPlanError, readPlan, sessionProblem, signInAdvice, type ChatChunk } from './chatgpt-plan.mts';
import { readChatAnswer, type AgentFormat, type AgentRequest, type Json } from './chat-answer.mts';
import { ANTHROPIC_MESSAGES } from './anthropic-messages.mts';
import { RESPONSES } from './responses-api.mts';
import type { LocalConfig, Target } from './config.mts';
import { conversationId, signalsOf, taskHasImages, withTaskImagesAsNotes, type Picker, type ReadsImages, type TierPick } from './decide.mts';
import type { Outcome, RequestRecord } from './request-log.mts';
import { MAX_WAIT_MS, pause, retryAfterMs } from './retry-after.mts';
import { errorMessageOf, isUsageLimit, limitReply } from './limits.mts';
import { problemNotice, statusLine } from './status-line.mts';
import type { TraceInput } from './traces.mts';

export type LocalServer = {
  url: string;
  close(): Promise<void>;
};

export type LocalServerOptions = {
  config: LocalConfig;
  keys: Record<string, string>;
  endpoints: Record<string, string>;
  picker: Picker;
  record?: (record: RequestRecord) => void;
  warn: (line: string) => void;
  takeSaveProblems?: () => string[];
  targetReadsImages?: (target: Target) => Promise<ReadsImages>;
  chatgpt?: () => Promise<Session>;
  phantom?: { baseUrl?: string; key: () => string | null };
  token: string;
  trace?: (input: TraceInput) => void;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
};

type Attempt =
  | { kind: 'pipe' | 'plan'; answer: Response }
  | { kind: 'reply'; status: number; body: string; headers?: Record<string, string>; retry?: true; outcome: Outcome; logStatus: number | null; code?: string; tokens?: RequestRecord['tokens']; advice?: string };

export const LOCAL_MODEL = 'phantom';

export const endpointKey = (target: Target) => `${target.account}:${target.model}`;

/** Answer headers that describe the upstream's connection or encoding, not the answer. fetch has already decoded the body. */
const HOP_BACK = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length']);

function withModel(raw: string, model: string): string {
  return applyEdits(raw, modify(raw, ['model'], model, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
}

class UsageReader {
  private pending = '';
  private whole: string[] = [];
  private wholeSize = 0;
  usage: { in: number; out: number } | null = null;
  sawDone = false;

  private readonly stream: boolean;

  constructor(stream: boolean) {
    this.stream = stream;
  }

  feed(text: string): void {
    if (!this.stream) {
      if (this.wholeSize < 4_000_000) this.whole.push(text);
      this.wholeSize += text.length;
      return;
    }
    const lines = (this.pending + text).split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) this.read(line.replace(/^data:\s*/, ''));
  }

  done(): void {
    if (this.stream) this.read(this.pending.replace(/^data:\s*/, ''));
    else if (this.wholeSize < 4_000_000) this.read(this.whole.join(''));
    this.pending = '';
    this.whole = [];
  }

  private read(json: string): void {
    if (json.trim() === '[DONE]') this.sawDone = true;
    if (!json.includes('"usage"')) return;
    try {
      const usage = (JSON.parse(json) as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }).usage;
      if (typeof usage?.prompt_tokens === 'number' && typeof usage.completion_tokens === 'number') {
        this.usage = { in: usage.prompt_tokens, out: usage.completion_tokens };
      }
    } catch {
    }
  }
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

function networkCodeOf(err: unknown): string | undefined {
  const code = err instanceof Error ? (err.cause as { code?: unknown } | undefined)?.code : undefined;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : undefined;
}

type Ended = { status: number | null; outcome: Outcome; firstByte: number | null; tokens: RequestRecord['tokens']; code?: string };

type RelayContext = {
  res: ServerResponse;
  target: Target;
  signal: AbortSignal;
  firstByte: number;
  received: { sse: boolean };
  headersFor: (status: number, outcome?: Outcome, advice?: string, code?: string) => Record<string, string>;
  refusedKeyAdvice: (status: number) => string | undefined;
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
  ctx.finish({ status: attempt.logStatus, outcome: attempt.outcome, firstByte: attempt.logStatus === null ? null : ctx.firstByte, tokens: attempt.tokens ?? null, code: attempt.code });
}

async function relayTranslated(ctx: RelayContext, attempt: Attempt, format: AgentFormat, writer: AgentRequest['writer']): Promise<void> {
  const { res, target } = ctx;
  if (attempt.kind === 'reply' || !attempt.answer.ok) {
    const answered = attempt.kind === 'reply' ? attempt : await answeredWith(attempt.answer);
    const advice = attempt.kind === 'reply' ? attempt.advice : ctx.refusedKeyAdvice(answered.status);
    res.writeHead(answered.status, { 'content-type': 'application/json', ...answered.headers, ...ctx.headersFor(answered.status, answered.outcome, advice, answered.code) });
    res.end(format.error(answered.status, answered.body));
    ctx.keep(answered.body);
    ctx.finish({ status: answered.logStatus, outcome: answered.outcome, firstByte: answered.logStatus === null ? null : ctx.firstByte, tokens: answered.tokens ?? null, code: answered.code });
    return;
  }
  if (writer.stream) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...ctx.headersFor(200) });
  ctx.received.sse = true;
  const onChunk = (chunk: ChatChunk) => {
    ctx.keep(`data: ${JSON.stringify(chunk)}\n\n`);
    const text = writer.write(chunk);
    if (writer.stream && text) res.write(text);
  };
  const read = attempt.kind === 'plan' ? await readPlan(attempt.answer, target.model, onChunk) : { ...(await readChatAnswer(attempt.answer, onChunk)), code: undefined };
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
  ctx.finish({ status: attempt.answer.status, outcome, firstByte: ctx.firstByte, tokens: read.tokens, code: read.code });
}

async function relayAnswer(ctx: RelayContext, answer: Response): Promise<void> {
  const { res } = ctx;
  const advice = ctx.refusedKeyAdvice(answer.status);
  const back: Record<string, string> = {};
  answer.headers.forEach((value, name) => {
    if (!HOP_BACK.has(name.toLowerCase())) back[name] = value;
  });
  res.writeHead(answer.status, { ...back, ...ctx.headersFor(answer.status, undefined, advice) });
  ctx.received.sse = (answer.headers.get('content-type') ?? '').includes('event-stream');
  const usage = new UsageReader(ctx.received.sse);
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
  ctx.finish({ status: answer.status, outcome, firstByte: ctx.firstByte, tokens: usage.usage });
}

async function relayPlan(ctx: RelayContext, answer: Response, wantsUsage: boolean): Promise<void> {
  const { res } = ctx;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...ctx.headersFor(200) });
  ctx.received.sse = true;
  const { done, code, tokens } = await readPlan(answer, ctx.target.model, (chunk) => {
    const event = `data: ${JSON.stringify(chunk)}\n\n`;
    if (!chunk.usage || wantsUsage) res.write(event);
    ctx.keep(event);
  });
  const outcome: Outcome = ctx.signal.aborted ? 'client-closed' : done ? 'ok' : 'stream-failed';
  if (outcome === 'ok') res.end('data: [DONE]\n\n');
  else res.destroy();
  ctx.finish({ status: answer.status, outcome, firstByte: ctx.firstByte, tokens, code });
}

const wantsUsage = (options: unknown): boolean => typeof options === 'object' && options !== null && (options as { include_usage?: unknown }).include_usage === true;

export async function startLocalServer(opts: LocalServerOptions): Promise<LocalServer> {
  const { config, keys, endpoints } = opts;
  const token = Buffer.from(opts.token);
  const run = `run_${randomBytes(4).toString('hex')}`;
  const phantomUrl = `${apiBase(opts.phantom?.baseUrl)}/chat/completions`;
  let port = 0;
  const inFlight = new Set<Promise<void>>();

  async function tryKeyAccount(target: Target, kind: 'key' | 'phantom', raw: string, accept: string | undefined, signal: AbortSignal): Promise<Attempt> {
    let phantomKey: string | null = null;
    if (kind === 'phantom') {
      try {
        phantomKey = opts.phantom?.key() ?? null;
      } catch (err) {
        if (!(err instanceof CliError)) throw err;
        opts.warn(err.message);
        return { kind: 'reply', status: 503, body: JSON.stringify(errorBody('phantom_key_unreadable', err.message)), outcome: 'not-signed-in', logStatus: null, advice: err.message };
      }
    }
    if (kind === 'phantom' && !phantomKey) {
      const advice = 'Run phantom login to sign in to Phantom AI.';
      const body = JSON.stringify(errorBody('phantom_not_signed_in', advice));
      return { kind: 'reply', status: 503, body, outcome: 'not-signed-in', logStatus: null, advice };
    }
    let answer: Response;
    try {
      const accountHeaders: Record<string, string> = kind === 'phantom' ? { authorization: `Bearer ${phantomKey}`, 'x-phantom-agent': 'coding-agent' } : { authorization: `Bearer ${keys[target.account]}` };
      const request: RequestInit = {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: accept ?? 'application/json', 'user-agent': `phantom-local/${VERSION}`, ...accountHeaders },
        body: withModel(raw, target.model),
        signal,
      };
      answer = kind === 'phantom' ? await fetch(phantomUrl, { ...request, redirect: 'error' }) : await fetch(endpoints[endpointKey(target)], request);
    } catch (err) {
      return unreachable(target, err);
    }
    return { kind: 'pipe', answer };
  }

  async function tryPlan(target: Target, body: Record<string, unknown>, signal: AbortSignal): Promise<Attempt> {
    const session: Session = (await opts.chatgpt?.()) ?? { kind: 'signed-out' };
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
    if (answer.ok) return readWholePlan(target, answer);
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

  async function readWholePlan(target: Target, answer: Response): Promise<Attempt> {
    const chunks: ChatChunk[] = [];
    const { done, code, tokens } = await readPlan(answer, target.model, (chunk) => chunks.push(chunk));
    if (done) return { kind: 'reply', status: 200, body: JSON.stringify(chunksToCompletion(chunks)), outcome: 'ok', logStatus: 200, tokens };
    const reply = JSON.stringify(errorBody('upstream_failed', `The ChatGPT plan stopped before it finished the answer${code ? ` (${code})` : ''}.`));
    return { kind: 'reply', status: 502, body: reply, outcome: 'stream-failed', logStatus: answer.status, tokens, ...(code && { code }) };
  }

  function unreachable(target: Target, err: unknown): Attempt {
    const code = networkCodeOf(err);
    const reason = code ?? (err instanceof Error ? err.name : 'Error');
    const body = JSON.stringify(errorBody('upstream_unreachable', `phantom could not reach account "${shown(target.account)}" (${reason}).`));
    return { kind: 'reply', status: 502, body, outcome: 'unreachable', logStatus: null, ...(code && { code }) };
  }

  async function chat(req: IncomingMessage, res: ServerResponse, format: AgentFormat | null) {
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
    const bytes = await readCappedBody(req);
    if (bytes === OVER_BODY_CAP) return refuse(413, 'request_too_large', 'phantom takes a request body of up to 32 MB.');
    let agentBody: Json;
    try {
      agentBody = JSON.parse(bytes.toString('utf8'));
      if (!agentBody || typeof agentBody !== 'object' || Array.isArray(agentBody)) throw new TypeError();
    } catch {
      return refuse(400, 'invalid_request_error', 'The request body must be a JSON object.');
    }
    const translated: AgentRequest | null = format ? format.request(agentBody) : null;
    const body: { messages?: unknown; stream?: unknown; stream_options?: unknown } = translated ? translated.chat : agentBody;
    const raw = translated ? JSON.stringify(translated.chat) : bytes.toString('utf8');
    const headers = headersOf(req);
    const convo = conversationId(headers, body.messages);
    const decideStart = performance.now();
    const pick: TierPick = await opts.picker(headers, body.messages);
    const decide = msSince(decideStart);
    const target = config.tiers[pick.tier];
    const headersFor = (status: number, imagesLeftOut: boolean, outcome?: Outcome, advice?: string, code?: string): Record<string, string> => {
      const answered = { pick, account: target.account, model: target.model, status, outcome, advice, code, saveProblems: opts.takeSaveProblems?.(), imagesLeftOut };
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

    const finish = (end: Ended) => {
      const record: RequestRecord = {
        v: 2,
        at,
        id,
        run,
        phantom: VERSION,
        sensitivity: config.sensitivity,
        conversation: convo ? `c_${convo.slice(2, 10)}` : null,
        messages: Array.isArray(body.messages) ? body.messages.length : 0,
        stream: agentBody.stream === true,
        picked: pick.tier,
        reason: pick.reason,
        account: target.account,
        model: target.model,
        ...(end.code && { code: end.code }),
        status: end.status,
        outcome: end.outcome,
        ms: { decide, first_byte: end.firstByte, total: msSince(arrived) },
        tokens: end.tokens,
        signals: signalsOf(body.messages),
      };
      opts.record?.(record);
      opts.trace?.({ record, tiers: config.tiers, request: body, received: { sse: received.sse, text: received.parts.join('') } });
    };
    const noAnswer = (outcome: Outcome) => ({ status: null, outcome, firstByte: null, tokens: null });

    if (abort.signal.aborted) return finish(noAnswer('client-closed'));

    const accept = typeof req.headers.accept === 'string' ? req.headers.accept : undefined;
    const account = config.accounts[target.account];
    const hasImages = taskHasImages(body.messages);

    function send(attempt: Attempt, imagesLeftOut: boolean) {
      const ctx: RelayContext = {
        res,
        target,
        signal: abort.signal,
        firstByte: msSince(arrived),
        received,
        headersFor: (status, outcome, advice, code) => headersFor(status, imagesLeftOut, outcome, advice, code),
        refusedKeyAdvice,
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
      const attempt = await inPlainWords(account.provider === CHATGPT_PLAN.provider
        ? await tryPlan(target, sentBody, abort.signal)
        : await tryKeyAccount(target, account.provider === PHANTOM_AI.provider ? 'phantom' : 'key', imagesLeftOut ? JSON.stringify(sentBody) : raw, accept, abort.signal));
      if (abort.signal.aborted) {
        if (attempt.kind !== 'reply') await attempt.answer.body?.cancel().catch(() => {});
        return finish(noAnswer('client-closed'));
      }
      const ms = retried ? null : waitFor(attempt);
      if (ms === null) return send(attempt, imagesLeftOut);
      retried = true;
      if (attempt.kind !== 'reply') await attempt.answer.body?.cancel().catch(() => {});
      await (opts.wait ?? pause)(ms, abort.signal);
      if (abort.signal.aborted) return finish(noAnswer('client-closed'));
    }

    async function inPlainWords(attempt: Attempt): Promise<Attempt> {
      const status = attempt.kind === 'reply' ? attempt.status : attempt.answer.status;
      const phantom = account.provider === PHANTOM_AI.provider;
      const atLimit = phantom ? status === 429 || status === 402 : status === 429 || (attempt.kind === 'reply' && isUsageLimit(attempt.code));
      if (!atLimit) return attempt;
      const answered = attempt.kind === 'reply' ? attempt : await answeredWith(attempt.answer);
      if (phantom) {
        const advice = errorMessageOf(answered.body);
        return { ...answered, ...(status === 429 && { retry: true }), ...(advice && { advice }) };
      }
      const retryAfter = answered.headers?.['retry-after'] ?? null;
      const limit = limitReply({ tier: pick.tier, account: target.account, provider: account.provider }, { text: answered.body, retryAfter, code: answered.code });
      return { ...answered, status: 429, body: limit.body, retry: true, advice: limit.advice, ...(limit.code && { code: limit.code }) };
    }

    function refusedKeyAdvice(status: number): string | undefined {
      if (status !== 401 && status !== 403) return undefined;
      if (account.provider === PHANTOM_AI.provider) {
        const advice = 'Phantom AI refused the saved key. Run phantom logout, then phantom login.';
        opts.warn(advice);
        return advice;
      }
      return undefined;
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
