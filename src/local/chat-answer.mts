// docs: What phantom on this computer shares between the agent formats it answers besides Chat Completions (Claude Code's Anthropic Messages in anthropic-messages.mts, Codex's Responses in responses-api.mts): `AgentFormat`, which turns an agent's request into the Chat Completions body phantom routes (always streamed, with usage) and writes the answer back in the agent's own format; `readChatAnswer`, which reads an account's Chat Completions answer, streamed or whole, into Chat chunks; `AnswerSoFar`, the text, tool calls, finish reason and usage those chunks add up to; and `systemTextFirst`, which joins every system message into one at the start, where every account takes it. Sends nothing and reads no files
import type { ChatChunk } from './chatgpt-plan.mts';

export type Json = Record<string, unknown>;

export const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

export type AnswerWriter =
  | { stream: true; write(chunk: ChatChunk): string; end(): string; fail(message: string): string }
  | { stream: false; write(chunk: ChatChunk): string; end(): string };

export type AgentRequest = { chat: Json; writer: AnswerWriter };

export type AgentFormat = {
  request(body: Json): AgentRequest;
  error(status: number, text: string): string;
};

type FinishReason = NonNullable<ChatChunk['choices'][number]['finish_reason']>;
type ChatUsage = NonNullable<ChatChunk['usage']>;
type ToolCallDelta = NonNullable<ChatChunk['choices'][number]['delta']['tool_calls']>[number];

export type ToolCallSoFar = { id: string; name: string; arguments: string };

export class AnswerSoFar {
  id = 'phantom-local';
  model = '';
  created = Math.floor(Date.now() / 1000);
  text = '';
  finish: FinishReason | null = null;
  usage: ChatUsage | undefined;
  private readonly callsByIndex = new Map<number, ToolCallSoFar>();
  private seen = false;

  take(chunk: ChatChunk): string {
    if (!this.seen) {
      this.seen = true;
      this.id = chunk.id;
      this.model = chunk.model;
      this.created = chunk.created;
    }
    if (chunk.usage) this.usage = chunk.usage;
    let text = '';
    for (const { delta, finish_reason } of chunk.choices) {
      text += (delta.content ?? '') + (delta.refusal ?? '');
      for (const part of delta.tool_calls ?? []) {
        const call = this.callsByIndex.get(part.index) ?? { id: '', name: '', arguments: '' };
        this.callsByIndex.set(part.index, call);
        call.id ||= part.id ?? '';
        call.name ||= part.function.name ?? '';
        call.arguments += part.function.arguments;
      }
      this.finish = finish_reason ?? this.finish;
    }
    this.text += text;
    return text;
  }

  get calls(): ToolCallSoFar[] {
    return [...this.callsByIndex.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
  }
}

export function systemTextFirst(messages: Json[]): Json[] {
  const system = messages.filter((message) => message.role === 'system').map((message) => message.content).filter(Boolean).join('\n\n');
  const others = messages.filter((message) => message.role !== 'system');
  return system ? [{ role: 'system', content: system }, ...others] : others;
}

export function toolInput(args: string): Json {
  try {
    const parsed: unknown = JSON.parse(args);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const FINISH_REASONS = new Set<unknown>(['stop', 'length', 'tool_calls', 'content_filter']);

function chatUsage(usage: unknown): ChatUsage | undefined {
  if (!isObject(usage) || typeof usage.prompt_tokens !== 'number' || typeof usage.completion_tokens !== 'number') return undefined;
  const cached = isObject(usage.prompt_tokens_details) ? usage.prompt_tokens_details.cached_tokens : undefined;
  const reasoning = isObject(usage.completion_tokens_details) ? usage.completion_tokens_details.reasoning_tokens : undefined;
  return {
    prompt_tokens: usage.prompt_tokens,
    completion_tokens: usage.completion_tokens,
    total_tokens: typeof usage.total_tokens === 'number' ? usage.total_tokens : usage.prompt_tokens + usage.completion_tokens,
    ...(typeof cached === 'number' && { prompt_tokens_details: { cached_tokens: cached } }),
    ...(typeof reasoning === 'number' && { completion_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

function toolCallDeltas(calls: unknown): ToolCallDelta[] {
  return list(calls).flatMap((call, position) => {
    if (!isObject(call)) return [];
    const fn = isObject(call.function) ? call.function : {};
    return [{
      index: typeof call.index === 'number' ? call.index : position,
      ...(typeof call.id === 'string' && { id: call.id }),
      function: { ...(typeof fn.name === 'string' && { name: fn.name }), arguments: str(fn.arguments) ?? '' },
    }];
  });
}

function chunkOf(raw: unknown): ChatChunk | null {
  if (!isObject(raw) || !Array.isArray(raw.choices)) return null;
  const choices = raw.choices.filter(isObject).filter((choice) => (choice.index ?? 0) === 0).map((choice) => {
    const delta = isObject(choice.delta) ? choice.delta : isObject(choice.message) ? choice.message : {};
    const calls = toolCallDeltas(delta.tool_calls);
    return {
      index: 0,
      delta: {
        ...(typeof delta.content === 'string' && { content: delta.content }),
        ...(typeof delta.refusal === 'string' && { refusal: delta.refusal }),
        ...(calls.length && { tool_calls: calls }),
      },
      finish_reason: FINISH_REASONS.has(choice.finish_reason) ? (choice.finish_reason as FinishReason) : choice.finish_reason ? 'stop' : null,
    };
  });
  const usage = chatUsage(raw.usage);
  return {
    id: str(raw.id) ?? 'phantom-local',
    object: 'chat.completion.chunk',
    created: typeof raw.created === 'number' ? raw.created : Math.floor(Date.now() / 1000),
    model: str(raw.model) ?? '',
    choices,
    ...(usage && { usage }),
  };
}

export type ChatAnswerRead = { done: boolean; tokens: { in: number; out: number } | null };

export async function readChatAnswer(answer: Response, onChunk: (chunk: ChatChunk) => void): Promise<ChatAnswerRead> {
  let tokens: ChatAnswerRead['tokens'] = null;
  const take = (raw: unknown) => {
    const chunk = chunkOf(raw);
    if (!chunk) return;
    if (chunk.usage) tokens = { in: chunk.usage.prompt_tokens, out: chunk.usage.completion_tokens };
    onChunk(chunk);
  };
  if (!(answer.headers.get('content-type') ?? '').includes('event-stream')) {
    try {
      take(JSON.parse(await answer.text()));
      return { done: true, tokens };
    } catch {
      return { done: false, tokens };
    }
  }
  const decoder = new TextDecoder();
  let pending = '';
  let sawDone = false;
  let broke = false;
  const readLine = (line: string) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') sawDone = true;
    else if (data) {
      try {
        take(JSON.parse(data));
      } catch {
      }
    }
  };
  try {
    for await (const piece of (answer.body ?? []) as AsyncIterable<Uint8Array>) {
      const lines = (pending + decoder.decode(piece, { stream: true })).split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) readLine(line.replace(/\r$/, ''));
    }
    readLine(pending.replace(/\r$/, ''));
  } catch {
    broke = true;
  }
  return { done: !broke || sawDone, tokens };
}
