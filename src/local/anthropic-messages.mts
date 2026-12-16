// docs: Claude Code's Anthropic Messages API (https://docs.claude.com/en/api/messages, streaming events at https://docs.claude.com/en/docs/build-with-claude/streaming) on phantom on this computer. A Messages request becomes the Chat Completions body phantom routes: system and mid-conversation system text (joined into one system message first, the one place every account takes it), text, images and PDFs, tool use and tool results (a result's images and PDFs follow the results as one user message), tools, tool_choice, max_tokens, temperature, top_p, stop sequences and effort. Thinking blocks, server tools and deferred tools (`defer_loading`) are left out, since no Chat Completions account takes them. The account's Chat chunks become Messages events (text streams as it arrives; each tool call is sent whole once the answer ends) or one message, and an error becomes Anthropic's error shape. Sends nothing and reads no files
import type { ChatChunk } from './chatgpt-plan.mts';
import { AnswerSoFar, isObject, list, str, systemTextFirst, toolInput, type AgentFormat, type AnswerWriter, type Json } from './chat-answer.mts';
import { errorMessageOf } from './limits.mts';

export const ANTHROPIC_MESSAGES: AgentFormat = {
  request: (body) => ({ chat: messagesToChat(body), writer: body.stream === true ? streamWriter() : wholeWriter() }),
  error: anthropicError,
};

export function messagesToChat(body: Json): Json {
  const system = blocksText(blocksOf(body.system));
  const messages: Json[] = system ? [{ role: 'system', content: system }] : [];
  for (const message of list(body.messages)) if (isObject(message)) messages.push(...chatMessages(message));
  const chat: Json = { ...(typeof body.model === 'string' && { model: body.model }), messages: systemTextFirst(messages), stream: true, stream_options: { include_usage: true } };
  const tools = list(body.tools).flatMap(chatTool);
  if (tools.length) {
    chat.tools = tools;
    const choice = toolChoice(body.tool_choice);
    if (choice) chat.tool_choice = choice;
    if (isObject(body.tool_choice) && body.tool_choice.disable_parallel_tool_use === true) chat.parallel_tool_calls = false;
  }
  if (typeof body.max_tokens === 'number') chat.max_completion_tokens = body.max_tokens;
  if (typeof body.temperature === 'number') chat.temperature = body.temperature;
  if (typeof body.top_p === 'number') chat.top_p = body.top_p;
  const stop = list(body.stop_sequences).filter((s) => typeof s === 'string');
  if (stop.length) chat.stop = stop;
  const effort = reasoningEffort(body);
  if (effort) chat.reasoning_effort = effort;
  return chat;
}

function blocksOf(content: unknown): Json[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : list(content).filter(isObject);
}

function blocksText(blocks: Json[]): string {
  return blocks.flatMap((block) => (block.type === 'text' ? [str(block.text) ?? ''] : block.type === 'tool_reference' ? [str(block.tool_name) ?? ''] : [])).join('\n\n');
}

function chatMessages(message: Json): Json[] {
  const blocks = blocksOf(message.content);
  switch (message.role) {
    case 'user':
      return userMessages(blocks);
    case 'assistant':
      return [assistantMessage(blocks)];
    case 'system':
      return [{ role: 'system', content: blocksText(blocks) }];
    default:
      return [];
  }
}

function assistantMessage(blocks: Json[]): Json {
  const text = blocks.filter((block) => block.type === 'text').map((block) => str(block.text) ?? '').join('');
  const calls = blocks
    .filter((block) => block.type === 'tool_use')
    .map((block) => ({ id: str(block.id) ?? '', type: 'function', function: { name: str(block.name) ?? '', arguments: JSON.stringify(isObject(block.input) ? block.input : {}) } }));
  if (!calls.length) return { role: 'assistant', content: text };
  return { role: 'assistant', content: text || null, tool_calls: calls };
}

function userMessages(blocks: Json[]): Json[] {
  const results: Json[] = [];
  const parts: Json[] = [];
  for (const block of blocks) {
    if (block.type !== 'tool_result') {
      parts.push(...userParts(block));
      continue;
    }
    const content = blocksOf(block.content);
    results.push({ role: 'tool', tool_call_id: str(block.tool_use_id) ?? '', content: blocksText(content) });
    parts.push(...content.filter((part) => part.type !== 'text').flatMap(userParts));
  }
  if (!parts.length) return results;
  const onlyText = parts.every((part) => part.type === 'text');
  return [...results, { role: 'user', content: onlyText ? parts.map((part) => part.text).join('\n\n') : parts }];
}

function userParts(block: Json): Json[] {
  const source = isObject(block.source) ? block.source : {};
  const base64 = source.type === 'base64' && typeof source.data === 'string' ? `data:${str(source.media_type) ?? 'application/octet-stream'};base64,${source.data}` : undefined;
  if (block.type === 'text') return [{ type: 'text', text: str(block.text) ?? '' }];
  if (block.type === 'image' && base64) return [{ type: 'image_url', image_url: { url: base64 } }];
  if (block.type === 'image' && source.type === 'url' && typeof source.url === 'string') return [{ type: 'image_url', image_url: { url: source.url } }];
  if (block.type === 'document' && base64) return [{ type: 'file', file: { filename: str(block.title) ?? 'document.pdf', file_data: base64 } }];
  if (block.type === 'document' && source.type === 'text' && typeof source.data === 'string') return [{ type: 'text', text: source.data }];
  return [];
}

function chatTool(tool: unknown): Json[] {
  if (!isObject(tool) || (tool.type !== undefined && tool.type !== 'custom') || tool.defer_loading === true || typeof tool.name !== 'string') return [];
  const parameters = isObject(tool.input_schema) ? tool.input_schema : { type: 'object', properties: {} };
  return [{ type: 'function', function: { name: tool.name, ...(typeof tool.description === 'string' && { description: tool.description }), parameters } }];
}

function toolChoice(choice: unknown): unknown {
  if (!isObject(choice)) return undefined;
  switch (choice.type) {
    case 'auto':
      return 'auto';
    case 'any':
      return 'required';
    case 'none':
      return 'none';
    case 'tool':
      return typeof choice.name === 'string' ? { type: 'function', function: { name: choice.name } } : undefined;
    default:
      return undefined;
  }
}

const EFFORTS: Record<string, string> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' };

function reasoningEffort(body: Json): string | undefined {
  if (isObject(body.thinking) && body.thinking.type === 'disabled') return undefined;
  const effort = isObject(body.output_config) ? body.output_config.effort : undefined;
  return typeof effort === 'string' && Object.hasOwn(EFFORTS, effort) ? EFFORTS[effort] : undefined;
}

const STOP_REASONS = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', content_filter: 'refusal' } as const;

function stopReason(answer: AnswerSoFar): string {
  if (answer.calls.length) return 'tool_use';
  return STOP_REASONS[answer.finish ?? 'stop'];
}

function usageOf(answer: AnswerSoFar): Json {
  const cached = answer.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    input_tokens: Math.max(0, (answer.usage?.prompt_tokens ?? 0) - cached),
    output_tokens: answer.usage?.completion_tokens ?? 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
}

const messageId = (answer: AnswerSoFar) => `msg_${answer.id.replace(/^chatcmpl-/, '')}`;

function streamWriter(): AnswerWriter {
  const answer = new AnswerSoFar();
  const event = (type: string, data: Json) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  let started = false;
  let textOpen = false;
  let blocks = 0;
  const start = () => {
    if (started) return '';
    started = true;
    const message = { id: messageId(answer), type: 'message', role: 'assistant', model: answer.model, content: [], stop_reason: null, stop_sequence: null, usage: usageOf(answer) };
    return event('message_start', { message });
  };
  return {
    stream: true,
    write(chunk: ChatChunk) {
      const text = answer.take(chunk);
      let out = start();
      if (!text) return out;
      if (!textOpen) out += event('content_block_start', { index: blocks, content_block: { type: 'text', text: '' } });
      textOpen = true;
      return out + event('content_block_delta', { index: blocks, delta: { type: 'text_delta', text } });
    },
    end() {
      let out = start();
      if (textOpen) out += event('content_block_stop', { index: blocks++ });
      textOpen = false;
      for (const call of answer.calls) {
        out += event('content_block_start', { index: blocks, content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } });
        out += event('content_block_delta', { index: blocks, delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolInput(call.arguments)) } });
        out += event('content_block_stop', { index: blocks++ });
      }
      out += event('message_delta', { delta: { stop_reason: stopReason(answer), stop_sequence: null }, usage: usageOf(answer) });
      return out + event('message_stop', {});
    },
    fail(message: string) {
      return start() + event('error', { error: { type: 'api_error', message } });
    },
  };
}

function wholeWriter(): AnswerWriter {
  const answer = new AnswerSoFar();
  return {
    stream: false,
    write(chunk: ChatChunk) {
      answer.take(chunk);
      return '';
    },
    end() {
      const content = [
        ...(answer.text ? [{ type: 'text', text: answer.text }] : []),
        ...answer.calls.map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: toolInput(call.arguments) })),
      ];
      return JSON.stringify({ id: messageId(answer), type: 'message', role: 'assistant', model: answer.model, content, stop_reason: stopReason(answer), stop_sequence: null, usage: usageOf(answer) });
    },
  };
}

const ERROR_TYPES: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  529: 'overloaded_error',
};

export function anthropicError(status: number, text: string): string {
  const message = errorMessageOf(text) ?? `The account answered ${status}.`;
  return JSON.stringify({ type: 'error', error: { type: ERROR_TYPES[status] ?? (status >= 500 ? 'api_error' : 'invalid_request_error'), message } });
}
