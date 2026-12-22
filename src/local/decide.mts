import { createHmac, randomBytes } from 'node:crypto';
import type { PhantomKeySource } from '../agents/phantom-key.mts';
import { CliError, PhantomApiError } from '../core/errors.mts';
import { answerError, apiBase, fetchAnswer } from '../core/request.mts';
import { agentSession, isHelperAgent, type RequestKind, type WorkerName } from './agent-headers.mts';
import type { Sensitivity, Tier } from './config.mts';
import { retryAfterMs } from './retry-after.mts';

export type NoTierCause = 'key-refused' | 'rate-limited' | 'request-too-large' | 'timed-out' | 'unreachable' | 'server-error' | 'bad-answer' | 'phantom-error';

export type NoTier = { cause: NoTierCause; sentence: string };

export type TierPick = { tier: Tier; reason: string; heldRequests?: number; noTier?: NoTier };

export type ServerTier = { tier: Tier; reason: string; heldRequests?: number };

export type AskForTier = (messages: unknown[], session: string | null, sensitivity: Sensitivity, heldRequests?: number) => Promise<ServerTier>;

export type ReadsImages = boolean | 'unknown';

export type ImageReaders = Record<Tier, ReadsImages>;

export type RoutingScope = { worker: WorkerName; independent: boolean; sensitivity?: Sensitivity; kind?: RequestKind; retryTier?: Tier };
export type Picker = (headers: Headers, messages: unknown, scope?: RoutingScope) => Promise<TierPick>;

export const MAX_MOVE_UP_TOKENS = 40_000;

const TIER_TIMEOUT_MS = 5_000;

const TIER_CALL_PAUSE_MS = 30_000;

/** Vercel refuses a request body over 4.5 MB with 413. */
const MAX_TIER_REQUEST_BYTES = 4_000_000;

const MOVES_UP_AT_ANY_SIZE = new Set(['router:override', 'said-failed', 'agent-failed', 'image']);

const UNAVAILABLE = 'router:unavailable';

const MAX_REMEMBERED = 1_000;
const ROUTING_MEMORY_MS = 60 * 60_000;

class TierCallRefused extends PhantomApiError {
  readonly retryAfterMs: number | null;

  constructor(refusal: PhantomApiError, message: string, retryAfterMs: number | null) {
    super(refusal.status, refusal.code, message);
    this.retryAfterMs = retryAfterMs;
  }
}

export function askPhantomForTier(key: PhantomKeySource, baseUrl: string, blocked?: () => string | null): AskForTier {
  return async (messages, session, sensitivity, heldRequests) => {
    const apiKey = await key.get();
    const block = blocked?.();
    if (block) throw new CliError(block, 'routing_blocked');
    const { res, answer } = await fetchAnswer(
      `${apiBase(baseUrl)}/tier`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...(heldRequests !== undefined && { 'x-phantom-held-requests': String(heldRequests) }), ...(session ? { 'x-phantom-session': session.slice(0, 200) } : {}) },
        body: JSON.stringify(tierRequestBodyUnderCap(messages, sensitivity)),
      },
      'POST /tier',
      TIER_TIMEOUT_MS,
    );
    if (!res.ok) {
      const refusal = answerError(res.status, answer);
      const keyRefused = res.status === 401 || res.status === 403;
      if (keyRefused) key.refused();
      const message = keyRefused ? `PHANTOM refused this computer's PHANTOM key (HTTP ${res.status}), so phantom makes a new one on the next try.` : refusal.message;
      throw new TierCallRefused(refusal, message, res.status === 429 ? retryAfterMs(res.headers.get('retry-after')) : null);
    }
    const { tier, reason } = (answer.json ?? {}) as { tier?: unknown; reason?: unknown };
    if ((tier === 'standard' || tier === 'frontier') && typeof reason === 'string' && reason) {
      const remaining = res.headers.get('x-phantom-held-requests');
      return { tier, reason, ...(remaining !== null && /^[0-8]$/.test(remaining) && { heldRequests: Number(remaining) }) };
    }
    throw new CliError('PHANTOM answered without a tier.', 'tier_answer_invalid');
  };
}

const BINARY_PART_TYPES = new Set(['image_url', 'input_image', 'image', 'input_audio', 'file', 'input_file']);

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function tierRequestBodyUnderCap(messages: unknown[], sensitivity: Sensitivity): { messages: unknown[]; sensitivity: Sensitivity } {
  const whole = { messages, sensitivity };
  if (jsonBytes(whole) <= MAX_TIER_REQUEST_BYTES) return whole;
  const withoutBinary = messages.map(withoutBinaryPayloads);
  const sizes = withoutBinary.map(jsonBytes);
  let bytes = jsonBytes({ messages: [], sensitivity }) + sizes.reduce((sum, size) => sum + size + 1, 0);
  let start = 0;
  while (bytes > MAX_TIER_REQUEST_BYTES && start < withoutBinary.length - 1) bytes -= sizes[start++] + 1;
  return { messages: withoutBinary.slice(start), sensitivity };
}

function withoutBinaryPayloads(message: unknown): unknown {
  const strip = (parts: unknown): unknown =>
    Array.isArray(parts)
      ? parts.map((part) => {
          if (!part || typeof part !== 'object') return part;
          const { type, content } = part as { type?: unknown; content?: unknown };
          if (typeof type === 'string' && BINARY_PART_TYPES.has(type)) return { type };
          return Array.isArray(content) ? { ...part, content: strip(content) } : part;
        })
      : parts;
  if (!message || typeof message !== 'object' || !Array.isArray((message as { content?: unknown }).content)) return message;
  return { ...message, content: strip((message as { content: unknown[] }).content) };
}

function noTierFrom(err: unknown): NoTier {
  if (err instanceof PhantomApiError) return { cause: causeOfStatus(err.status), sentence: err.message };
  if (err instanceof CliError) return { cause: CAUSE_OF_CLI_CODE[err.code] ?? 'phantom-error', sentence: err.message };
  return { cause: 'phantom-error', sentence: `(${err instanceof Error ? err.name : 'Error'})` };
}

const CAUSE_OF_CLI_CODE: Record<string, NoTierCause> = { request_timeout: 'timed-out', network_error: 'unreachable', tier_answer_invalid: 'bad-answer' };

function causeOfStatus(status: number): NoTierCause {
  if (status === 401 || status === 403) return 'key-refused';
  if (status === 413) return 'request-too-large';
  if (status === 429) return 'rate-limited';
  return status >= 500 ? 'server-error' : 'bad-answer';
}

function remember<T>(memory: Map<string, T>, convo: string, tier: T): void {
  memory.delete(convo);
  memory.set(convo, tier);
  if (memory.size > MAX_REMEMBERED) memory.delete(memory.keys().next().value!);
}

export function phantomPicker(opts: {
  askForTier: AskForTier;
  warn: (line: string) => void;
  sensitivity?: Sensitivity;
  maxMoveUpTokens?: number;
  imageReaders?: () => Promise<ImageReaders>;
}): Picker {
  const maxMoveUpTokens = opts.maxMoveUpTokens ?? MAX_MOVE_UP_TOKENS;
  const lastTier = new Map<string, Tier>();
  const holds = new Map<string, { remaining: number; expires: number }>();
  const completed = new Map<string, { pick: TierPick; expires: number }>();
  const warned = new Set<string>();
  const warnOnce = (line: string) => {
    if (warned.has(line)) return;
    warned.add(line);
    opts.warn(line);
  };

  let tierCallsPaused: { until: number; noTier: NoTier } | null = null;

  async function firstPick(headers: Headers, messages: unknown, convo: string | null, scope?: RoutingScope): Promise<TierPick> {
    const sensitivity = scope?.sensitivity ?? opts.sensitivity ?? 'balanced';
    const keptOrStandard = (noTier: NoTier): TierPick => ({ tier: (convo && lastTier.get(convo)) || 'standard', reason: UNAVAILABLE, noTier });
    if (tierCallsPaused && Date.now() < tierCallsPaused.until) return keptOrStandard(tierCallsPaused.noTier);
    try {
      const history = Array.isArray(messages) ? messages : [];
      const session = scope && (scope.worker !== 'Main' || (scope.kind && scope.kind !== 'primary')) ? null : agentSession(headers);
      if (scope?.kind === 'unknown') return await opts.askForTier(history, null, sensitivity, 0);
      if (!convo) return await opts.askForTier(history, session, sensitivity);
      const previous = holds.get(convo);
      const before = previous && previous.expires > Date.now() ? previous.remaining : 0;
      const answer = await opts.askForTier(history, session, sensitivity, before);
      if (answer.heldRequests !== undefined) {
        remember(holds, convo, { remaining: answer.heldRequests, expires: Date.now() + ROUTING_MEMORY_MS });
      }
      return answer;
    } catch (err) {
      if (err instanceof CliError && err.code === 'routing_blocked') throw err;
      const noTier = noTierFrom(err);
      const pauseMs = err instanceof TierCallRefused && err.retryAfterMs !== null && err.retryAfterMs > 0 ? err.retryAfterMs : TIER_CALL_PAUSE_MS;
      tierCallsPaused = { until: Date.now() + pauseMs, noTier };
      warnOnce(`phantom could not get a tier from PHANTOM, so each task kept the tier it had, or used Standard. ${noTier.sentence}`);
      return keptOrStandard(noTier);
    }
  }

  async function decide(headers: Headers, messages: unknown, convo: string | null, scope?: RoutingScope, step?: string, fixedPick?: TierPick) {
    const hasImages = taskHasImages(messages);
    let pick = fixedPick ?? await firstPick(headers, messages, convo, scope);
    const carryHold = pick.heldRequests !== undefined;
    if (hasImages && scope?.retryTier) {
      const readers = await opts.imageReaders?.();
      if (readers?.[scope.retryTier] !== true) throw new CliError('The chosen retry model needs confirmed image support.', 'routing_blocked');
    } else if (opts.imageReaders && hasImages) pick = pickForImages(pick, await opts.imageReaders());
    const onFrontier = convo !== null && lastTier.get(convo) === 'frontier';
    const waitsOnSize = pick.tier === 'frontier' && !onFrontier && !MOVES_UP_AT_ANY_SIZE.has(pick.reason);
    if (waitsOnSize && conversationTokens(messages) > maxMoveUpTokens) pick = { tier: 'standard', reason: 'too-large' };
    if (scope?.retryTier && pick.tier !== scope.retryTier) throw new CliError('The conversation is too long to move to the requested retry tier.', 'routing_blocked');
    if (convo) remember(lastTier, convo, pick.tier);
    if (step && carryHold) remember(completed, step, { pick, expires: Date.now() + ROUTING_MEMORY_MS });
    return pick;
  }

  const pending = new Map<string, Promise<TierPick>>();
  const tails = new Map<string, Promise<TierPick>>();
  return (headers, messages, scope) => {
    const convo = conversationId(headers, messages, scope?.worker, scope?.kind);
    const helper = scope ? scope.worker === 'Helpers' || (scope.worker !== 'Main' && !scope.independent) : isHelperAgent(headers);
    if (helper || scope?.kind === 'title') {
      return decide(headers, messages, convo, scope, undefined, { tier: 'standard', reason: 'helper' });
    }
    if (scope?.retryTier && scope.worker === 'Main' && scope.kind === 'primary') {
      return decide(headers, messages, convo, scope, undefined, { tier: scope.retryTier, reason: 'retry-choice' });
    }
    if (!convo) return decide(headers, messages, convo, scope);
    const step = convo + createHmac('sha256', SALT).update(JSON.stringify(messages)).digest('hex');
    const alreadyCompleted = completed.get(step);
    if (alreadyCompleted && alreadyCompleted.expires > Date.now()) return Promise.resolve(alreadyCompleted.pick);
    const alreadyPending = pending.get(step);
    if (alreadyPending) return alreadyPending;
    const previous = tails.get(convo);
    const start = () => decide(headers, messages, convo, scope, step);
    const result = (previous ? previous.then(start, start) : start()).finally(() => {
      pending.delete(step);
      if (tails.get(convo) === result) tails.delete(convo);
    });
    pending.set(step, result);
    tails.set(convo, result);
    return result;
  };
}

function pickForImages(pick: TierPick, readers: ImageReaders): TierPick {
  if (readers[pick.tier] !== false) return pick;
  const other: Tier = pick.tier === 'standard' ? 'frontier' : 'standard';
  return readers[other] !== false ? { tier: other, reason: 'image' } : pick;
}

export const IMAGE_NOTE =
  "[The person attached an image here, but the models phantom routes to can't read images, so it was left out. Start your answer by saying you couldn't look at the image because their models don't have vision, then help as well as you can from their text.]";

function role(message: unknown): unknown {
  return message && typeof message === 'object' ? (message as { role?: unknown }).role : undefined;
}

/** The person's latest typed message: the last user message that doesn't follow a tool result (pi sends an image a tool read as a user message right after the results). */
function taskStart(messages: unknown[]): number {
  for (let index = messages.length - 1; index > 0; index--) {
    if (role(messages[index]) === 'user' && role(messages[index - 1]) !== 'tool') return index;
  }
  return 0;
}

export function taskHasImages(messages: unknown): boolean {
  return Array.isArray(messages) && imageParts(messages.slice(taskStart(messages))).size > 0;
}

export function withTaskImagesAsNotes(messages: unknown[]): unknown[] {
  const start = taskStart(messages);
  const images = imageParts(messages.slice(start));
  const note = { type: 'text', text: IMAGE_NOTE };
  const swap = (parts: unknown): unknown =>
    Array.isArray(parts) ? parts.map((part) => (images.has(part) ? note : part && typeof part === 'object' && Array.isArray((part as { content?: unknown }).content) ? { ...part, content: swap((part as { content: unknown }).content) } : part)) : parts;
  return messages.map((message, index) => {
    if (index < start || !message || typeof message !== 'object') return message;
    const { content } = message as { content?: unknown };
    return Array.isArray(content) ? { ...message, content: swap(content) } : message;
  });
}

const SALT = randomBytes(32);

type Message = { role?: unknown; content?: unknown };

export function conversationId(headers: Headers, messages: unknown, worker: WorkerName = 'Main', kind: RequestKind = 'primary'): string | null {
  if (worker === 'Helpers' || kind === 'unknown') return null;
  if (!Array.isArray(messages)) return null;
  const all = messages as Message[];
  const isSystem = (m: Message) => m?.role === 'system' || m?.role === 'developer';
  const firstUserIndex = all.findIndex((m) => m?.role === 'user');
  const system = (firstUserIndex === -1 ? all : all.slice(0, firstUserIndex)).filter(isSystem);
  const list = all.filter((m) => !isSystem(m));
  const lastUserIndex = list.findLastIndex((m) => m?.role === 'user');
  if (lastUserIndex === -1) return null;
  const codexAuxiliary = kind !== 'primary' && headers.has('x-codex-turn-metadata');
  const session = codexAuxiliary ? headers.get('thread-id') : agentSession(headers);
  const scope = worker !== 'Main' ? ['worker-task', worker] : session ? ['session-task', session.slice(0, 200)] : ['prompt-task', JSON.stringify(system)];
  const h = createHmac('sha256', SALT);
  if (kind !== 'primary') h.update(kind).update('\0');
  for (const part of [...scope, JSON.stringify(list.slice(0, lastUserIndex + 1))]) h.update(part).update('\0');
  return 'c:' + h.digest('hex');
}

const IMAGE_TOKENS = 1_600;

function messageTokens(messages: unknown): number {
  if (!Array.isArray(messages)) return Math.max(1, Math.ceil(JSON.stringify(messages || '').length / 4));
  const images = imageParts(messages);
  const text = JSON.stringify(messages, (_key, value) => (images.has(value) ? '[image]' : value));
  return Math.max(1, Math.ceil(text.length / 4)) + images.size * IMAGE_TOKENS;
}

const INSTRUCTION_ROLES = new Set<unknown>(['system', 'developer']);

function conversationTokens(messages: unknown): number {
  if (!Array.isArray(messages)) return messageTokens(messages);
  return messageTokens(messages.filter((message) => !INSTRUCTION_ROLES.has((message as { role?: unknown } | null)?.role)));
}

function imageParts(messages: unknown[]): Set<object> {
  const images = new Set<object>();
  const collect = (parts: unknown) => {
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const { type, content } = part as { type?: unknown; content?: unknown };
      if (type === 'image_url' || type === 'input_image' || type === 'image') images.add(part);
      else if (type === 'tool_result') collect(content);
    }
  };
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    collect((message as { content?: unknown }).content);
    collect((message as { output?: unknown }).output);
  }
  return images;
}

export type Signals = {
  messages: number;
  user_turns: number;
  tool_calls: number;
  tool_errors_last_turn: number;
  images: number;
  tool_schemas: number;
  tool_schema_bytes: number;
  tokens_est: number;
};

const TOOL_ERROR = /\b(errors?|failed|exceptions?|traceback)\b|exit code [1-9]/i;

export function signalsOf(messages: unknown, tools?: unknown): Signals {
  const tool_schemas = Array.isArray(tools) ? tools.length : 0;
  const toolSchemasJson = tool_schemas ? JSON.stringify(tools) : '';
  const tool_schema_bytes = Buffer.byteLength(toolSchemasJson);
  const tokens_est = messageTokens(messages) + Math.ceil(toolSchemasJson.length / 4);
  if (!Array.isArray(messages)) return { messages: 0, user_turns: 0, tool_calls: 0, tool_errors_last_turn: 0, images: 0, tool_schemas, tool_schema_bytes, tokens_est };
  const all = messages as Array<{ role?: unknown; content?: unknown; tool_calls?: unknown } | null>;
  const lastTurn = all.slice(all.findLastIndex((m) => m?.role === 'assistant') + 1);
  return {
    messages: all.length,
    user_turns: all.filter((m) => m?.role === 'user').length,
    tool_calls: all.reduce((sum, m) => sum + (m?.role === 'assistant' && Array.isArray(m.tool_calls) ? m.tool_calls.length : 0), 0),
    tool_errors_last_turn: lastTurn.filter((m) => m?.role === 'tool' && TOOL_ERROR.test(typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))).length,
    images: imageParts(all).size,
    tool_schemas,
    tool_schema_bytes,
    tokens_est,
  };
}
