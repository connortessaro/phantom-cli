// docs: phantom's tier decision on this computer: a helper agent's side job stays on Standard without asking anyone; any other request asks Phantom's server for its tier (POST /v1/tier on the Phantom key, with the request's messages, the agent's session and the sensitivity local.json sets; the server checks the failure words, then asks the router, and keeps no message text), and goes to Frontier with one warning when the server can't be asked or doesn't answer within 5 seconds. On top of the server's answer: a task with an image goes to a tier whose model reads images (or, when none can, the image becomes a note that tells the model to say so), and a conversation over 40,000 estimated tokens, not counting its system and developer messages, moves up to Frontier only for the failure words, a router override or an image (so not when the server gave no tier), and one already on Frontier stays there. Keeps only a salted conversation id and its last tier, in memory. Also counts the request's signals for the request log (`signalsOf`): numbers only, no text
import { createHmac, randomBytes } from 'node:crypto';
import { CliError, PhantomApiError } from '../core/errors.mts';
import { request } from '../core/request.mts';
import { agentSession, isHelperAgent } from './agent-headers.mts';
import type { Sensitivity, Tier } from './config.mts';

export type TierPick = { tier: Tier; reason: string };

export type ServerTier = { tier: Tier; reason: string };

export type AskForTier = (messages: unknown[], session: string | null, sensitivity: Sensitivity) => Promise<ServerTier>;

export type ReadsImages = boolean | 'unknown';

export type ImageReaders = Record<Tier, ReadsImages>;

export type Picker = (headers: Headers, messages: unknown) => Promise<TierPick>;

export const MAX_MOVE_UP_TOKENS = 40_000;

const TIER_TIMEOUT_MS = 5_000;

const MOVES_UP_AT_ANY_SIZE = new Set(['router:override', 'said-failed', 'agent-failed', 'image']);

const NO_TIER_FROM_SERVER: TierPick = { tier: 'frontier', reason: 'router:unavailable' };

const MAX_REMEMBERED = 1_000;

export function askPhantomForTier(apiKey: string, baseUrl: string): AskForTier {
  return async (messages, session, sensitivity) => {
    const headers: Record<string, string> = session ? { 'x-phantom-session': session.slice(0, 200) } : {};
    const answer = await request<unknown>('POST', '/tier', apiKey, { messages, sensitivity }, baseUrl, headers, TIER_TIMEOUT_MS);
    const { tier, reason } = (answer ?? {}) as { tier?: unknown; reason?: unknown };
    if ((tier === 'standard' || tier === 'frontier') && typeof reason === 'string' && reason) return { tier, reason };
    throw new CliError('Phantom AI answered without a tier.', 'tier_answer_invalid');
  };
}

function remember(memory: Map<string, Tier>, convo: string, tier: Tier): void {
  memory.delete(convo);
  memory.set(convo, tier);
  if (memory.size > MAX_REMEMBERED) memory.delete(memory.keys().next().value!);
}

export function phantomPicker(opts: {
  askForTier: AskForTier | null;
  warn: (line: string) => void;
  sensitivity?: Sensitivity;
  maxMoveUpTokens?: number;
  imageReaders?: () => Promise<ImageReaders>;
}): Picker {
  const sensitivity = opts.sensitivity ?? 'balanced';
  const maxMoveUpTokens = opts.maxMoveUpTokens ?? MAX_MOVE_UP_TOKENS;
  const lastTier = new Map<string, Tier>();
  const warned = new Set<string>();
  const warnOnce = (line: string) => {
    if (warned.has(line)) return;
    warned.add(line);
    opts.warn(line);
  };

  async function firstPick(headers: Headers, messages: unknown): Promise<TierPick> {
    if (isHelperAgent(headers)) return { tier: 'standard', reason: 'helper' };
    if (!opts.askForTier) return NO_TIER_FROM_SERVER;
    try {
      return await opts.askForTier(Array.isArray(messages) ? messages : [], agentSession(headers), sensitivity);
    } catch (err) {
      warnOnce(`phantom could not get a tier from Phantom AI, so it picked Frontier. ${plainProblem(err)}`);
      return NO_TIER_FROM_SERVER;
    }
  }

  return async (headers, messages) => {
    const convo = conversationId(headers, messages);
    const hasImages = taskHasImages(messages);
    let pick = await firstPick(headers, messages);
    if (opts.imageReaders && hasImages) pick = pickForImages(pick, await opts.imageReaders());
    const onFrontier = convo !== null && lastTier.get(convo) === 'frontier';
    const waitsOnSize = pick.tier === 'frontier' && !onFrontier && !MOVES_UP_AT_ANY_SIZE.has(pick.reason);
    if (waitsOnSize && conversationTokens(messages) > maxMoveUpTokens) pick = { tier: 'standard', reason: 'too-large' };
    if (convo) remember(lastTier, convo, pick.tier);
    return pick;
  };
}

function plainProblem(err: unknown): string {
  if (err instanceof CliError || err instanceof PhantomApiError) return err.message;
  return `(${err instanceof Error ? err.name : 'Error'})`;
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

export function conversationId(headers: Headers, messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  const all = messages as Message[];
  const isSystem = (m: Message) => m?.role === 'system' || m?.role === 'developer';
  const firstUserIndex = all.findIndex((m) => m?.role === 'user');
  const system = (firstUserIndex === -1 ? all : all.slice(0, firstUserIndex)).filter(isSystem);
  const list = all.filter((m) => !isSystem(m));
  const lastUserIndex = list.findLastIndex((m) => m?.role === 'user');
  if (lastUserIndex === -1) return null;
  const session = agentSession(headers);
  const scope = session ? ['session-task', session.slice(0, 200)] : ['prompt-task', JSON.stringify(system)];
  const h = createHmac('sha256', SALT);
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
  tokens_est: number;
};

const TOOL_ERROR = /\b(errors?|failed|exceptions?|traceback)\b|exit code [1-9]/i;

export function signalsOf(messages: unknown): Signals {
  const tokens_est = messageTokens(messages);
  if (!Array.isArray(messages)) return { messages: 0, user_turns: 0, tool_calls: 0, tool_errors_last_turn: 0, images: 0, tokens_est };
  const all = messages as Array<{ role?: unknown; content?: unknown; tool_calls?: unknown } | null>;
  const lastTurn = all.slice(all.findLastIndex((m) => m?.role === 'assistant') + 1);
  return {
    messages: all.length,
    user_turns: all.filter((m) => m?.role === 'user').length,
    tool_calls: all.reduce((sum, m) => sum + (m?.role === 'assistant' && Array.isArray(m.tool_calls) ? m.tool_calls.length : 0), 0),
    tool_errors_last_turn: lastTurn.filter((m) => m?.role === 'tool' && TOOL_ERROR.test(typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))).length,
    images: imageParts(all).size,
    tokens_est,
  };
}
