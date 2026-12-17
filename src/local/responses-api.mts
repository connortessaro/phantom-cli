import type { ChatChunk } from './chatgpt-plan.mts';
import { AnswerSoFar, isObject, list, str, systemTextFirst, toolInput, type AgentFormat, type AnswerWriter, type Json } from './chat-answer.mts';
import { errorMessageOf } from './limits.mts';

type ToolName = { kind: 'function'; name: string; namespace?: string } | { kind: 'tool_search' };
type ToolNames = Map<string, ToolName>;

export const RESPONSES: AgentFormat = {
  request(body) {
    const { chat, names } = responsesToChat(body);
    return { chat, writer: body.stream === true ? streamWriter(names) : wholeWriter(names) };
  },
  error: responsesError,
};

const chatName = (name: string, namespace: string | undefined) => (namespace ? `${namespace}__${name}` : name);

const TOOL_SEARCH_NAME = 'tool_search';

export function responsesToChat(body: Json): { chat: Json; names: ToolNames } {
  const names: ToolNames = new Map();
  const items = typeof body.input === 'string' ? [{ type: 'message', role: 'user', content: body.input }] : list(body.input).filter(isObject);
  const loadedTools = items.filter((item) => item.type === 'tool_search_output').flatMap((output) => list(output.tools));
  const tools = [...list(body.tools), ...loadedTools].flatMap((tool) => chatTools(tool, names));
  const messages = chatMessages(body.instructions, items);
  const chat: Json = { ...(typeof body.model === 'string' && { model: body.model }), messages, stream: true, stream_options: { include_usage: true } };
  if (tools.length) {
    chat.tools = tools;
    const choice = toolChoice(body.tool_choice);
    if (choice) chat.tool_choice = choice;
    if (typeof body.parallel_tool_calls === 'boolean') chat.parallel_tool_calls = body.parallel_tool_calls;
  }
  if (typeof body.max_output_tokens === 'number') chat.max_completion_tokens = body.max_output_tokens;
  if (typeof body.temperature === 'number') chat.temperature = body.temperature;
  if (typeof body.top_p === 'number') chat.top_p = body.top_p;
  const effort = isObject(body.reasoning) ? body.reasoning.effort : undefined;
  if (typeof effort === 'string' && effort !== 'none') chat.reasoning_effort = effort;
  const format = responseFormat(body.text);
  if (format) chat.response_format = format;
  return { chat, names };
}

function chatTools(tool: unknown, names: ToolNames): Json[] {
  if (!isObject(tool)) return [];
  if (tool.type === 'namespace') return list(tool.tools).flatMap((inner) => functionTool(inner, str(tool.name), names));
  if (tool.type === 'tool_search' && tool.execution === 'client') {
    names.set(TOOL_SEARCH_NAME, { kind: 'tool_search' });
    return [{ type: 'function', function: { name: TOOL_SEARCH_NAME, ...(typeof tool.description === 'string' && { description: tool.description }), parameters: isObject(tool.parameters) ? tool.parameters : { type: 'object', properties: {} } } }];
  }
  return functionTool(tool, undefined, names);
}

function functionTool(tool: unknown, namespace: string | undefined, names: ToolNames): Json[] {
  if (!isObject(tool) || tool.type !== 'function' || typeof tool.name !== 'string') return [];
  const name = chatName(tool.name, namespace);
  if (names.has(name)) return [];
  names.set(name, { kind: 'function', name: tool.name, ...(namespace && { namespace }) });
  const parameters = isObject(tool.parameters) ? tool.parameters : { type: 'object', properties: {} };
  return [{ type: 'function', function: { name, ...(typeof tool.description === 'string' && { description: tool.description }), parameters } }];
}

function toolChoice(choice: unknown): unknown {
  if (choice === 'auto' || choice === 'none' || choice === 'required') return choice;
  if (isObject(choice) && choice.type === 'function' && typeof choice.name === 'string') return { type: 'function', function: { name: chatName(choice.name, str(choice.namespace)) } };
  return undefined;
}

function responseFormat(text: unknown): Json | undefined {
  const format = isObject(text) && isObject(text.format) ? text.format : {};
  if (format.type === 'json_object') return { type: 'json_object' };
  if (format.type !== 'json_schema') return undefined;
  return { type: 'json_schema', json_schema: Object.fromEntries(['name', 'schema', 'strict', 'description'].filter((key) => format[key] !== undefined).map((key) => [key, format[key]])) };
}

function loadedToolNames(tools: unknown[]): string[] {
  return tools.filter(isObject).flatMap((tool) => (tool.type === 'namespace' ? list(tool.tools).filter(isObject).map((inner) => chatName(str(inner.name) ?? '', str(tool.name))) : [str(tool.name) ?? '']));
}

function chatMessages(instructions: unknown, items: Json[]): Json[] {
  const messages: Json[] = typeof instructions === 'string' && instructions ? [{ role: 'system', content: instructions }] : [];
  const images: Json[] = [];
  const add = (message: Json) => {
    if (message.role !== 'tool' && images.length) messages.push({ role: 'user', content: images.splice(0) });
    messages.push(message);
  };
  const addCall = (call: Json) => {
    const last = messages.at(-1);
    if (last?.role === 'assistant') {
      last.tool_calls = [...list(last.tool_calls), call];
      if (last.content === '') last.content = null;
    } else add({ role: 'assistant', content: null, tool_calls: [call] });
  };
  for (const item of items) {
    const type = item.type ?? (item.role === undefined ? undefined : 'message');
    if (type === 'message' && item.role === 'user') add({ role: 'user', content: userContent(item.content) });
    else if (type === 'message' && (item.role === 'system' || item.role === 'developer')) add({ role: 'system', content: textOf(item.content) });
    else if (type === 'message' && item.role === 'assistant') add({ role: 'assistant', content: textOf(item.content) });
    else if (type === 'function_call') addCall({ id: str(item.call_id) ?? '', type: 'function', function: { name: chatName(str(item.name) ?? '', str(item.namespace)), arguments: str(item.arguments) ?? '' } });
    else if (type === 'tool_search_call') addCall({ id: str(item.call_id) ?? '', type: 'function', function: { name: TOOL_SEARCH_NAME, arguments: JSON.stringify(item.arguments ?? {}) } });
    else if (type === 'tool_search_output') add({ role: 'tool', tool_call_id: str(item.call_id) ?? '', content: loadedToolNames(list(item.tools)).join('\n\n') });
    else if (type === 'function_call_output') {
      add({ role: 'tool', tool_call_id: str(item.call_id) ?? '', content: textOf(item.output) });
      images.push(...list(item.output).filter(isObject).filter((part) => part.type === 'input_image').map(contentPart));
    }
  }
  if (images.length) messages.push({ role: 'user', content: images });
  return systemTextFirst(messages);
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  return list(content).filter(isObject).map((part) => str(part.text) ?? str(part.refusal) ?? '').join('');
}

function contentPart(part: Json): Json {
  if (part.type === 'input_image') return { type: 'image_url', image_url: { url: str(part.image_url) ?? '', ...(typeof part.detail === 'string' && { detail: part.detail }) } };
  if (part.type === 'input_file') return { type: 'file', file: Object.fromEntries(['file_data', 'file_id', 'filename'].filter((key) => typeof part[key] === 'string').map((key) => [key, part[key]])) };
  return { type: 'text', text: str(part.text) ?? '' };
}

function userContent(content: unknown): unknown {
  if (typeof content === 'string') return content;
  const parts = list(content).filter(isObject).filter((part) => ['input_text', 'output_text', 'input_image', 'input_file'].includes(String(part.type))).map(contentPart);
  return parts.every((part) => part.type === 'text') ? parts.map((part) => part.text).join('\n\n') : parts;
}

function usageOf(answer: AnswerSoFar): Json {
  return {
    input_tokens: answer.usage?.prompt_tokens ?? 0,
    input_tokens_details: { cached_tokens: answer.usage?.prompt_tokens_details?.cached_tokens ?? 0 },
    output_tokens: answer.usage?.completion_tokens ?? 0,
    output_tokens_details: { reasoning_tokens: answer.usage?.completion_tokens_details?.reasoning_tokens ?? 0 },
    total_tokens: answer.usage?.total_tokens ?? 0,
  };
}

const responseId = (answer: AnswerSoFar) => `resp_${answer.id.replace(/^chatcmpl-/, '')}`;

function messageItem(answer: AnswerSoFar, status: string): Json {
  return { id: `msg_${answer.id.replace(/^chatcmpl-/, '')}`, type: 'message', status, role: 'assistant', content: status === 'completed' ? [outputText(answer.text)] : [] };
}

const outputText = (text: string) => ({ type: 'output_text', text, annotations: [] });

function callItems(answer: AnswerSoFar, names: ToolNames): Json[] {
  return answer.calls.map((call, index) => {
    const known = names.get(call.name) ?? { kind: 'function', name: call.name };
    switch (known.kind) {
      case 'function':
        return { id: `fc_${index}_${call.id}`, type: 'function_call', status: 'completed', call_id: call.id, name: known.name, ...(known.namespace && { namespace: known.namespace }), arguments: call.arguments };
      case 'tool_search':
        return { id: `ts_${index}_${call.id}`, type: 'tool_search_call', status: 'completed', call_id: call.id, execution: 'client', arguments: toolInput(call.arguments) };
      default: {
        const unhandled: never = known;
        throw new Error(`unhandled tool kind ${JSON.stringify(unhandled)}`);
      }
    }
  });
}

function ending(answer: AnswerSoFar): { type: string; status: string; extra: Json } {
  if (answer.finish === 'length') return { type: 'response.incomplete', status: 'incomplete', extra: { incomplete_details: { reason: 'max_output_tokens' } } };
  if (answer.finish === 'content_filter') return { type: 'response.incomplete', status: 'incomplete', extra: { incomplete_details: { reason: 'content_filter' } } };
  return { type: 'response.completed', status: 'completed', extra: {} };
}

function responseObject(answer: AnswerSoFar, status: string, output: Json[], extra: Json = {}): Json {
  return { id: responseId(answer), object: 'response', created_at: answer.created, status, model: answer.model, output, ...extra };
}

function streamWriter(names: ToolNames): AnswerWriter {
  const answer = new AnswerSoFar();
  const output: Json[] = [];
  let sequence = 0;
  let started = false;
  let textAt: number | null = null;
  const event = (type: string, data: Json) => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`;
  const start = () => {
    if (started) return '';
    started = true;
    const response = responseObject(answer, 'in_progress', []);
    return event('response.created', { response }) + event('response.in_progress', { response });
  };
  const closeText = () => {
    if (textAt === null) return '';
    const item = messageItem(answer, 'completed');
    const at = { item_id: item.id, output_index: textAt, content_index: 0 };
    const out = event('response.output_text.done', { ...at, text: answer.text }) + event('response.content_part.done', { ...at, part: outputText(answer.text) }) + event('response.output_item.done', { output_index: textAt, item });
    output.push(item);
    textAt = null;
    return out;
  };
  return {
    stream: true,
    write(chunk: ChatChunk) {
      const text = answer.take(chunk);
      let out = start();
      if (!text) return out;
      const item = messageItem(answer, 'in_progress');
      if (textAt === null) {
        textAt = output.length;
        out += event('response.output_item.added', { output_index: textAt, item }) + event('response.content_part.added', { item_id: item.id, output_index: textAt, content_index: 0, part: outputText('') });
      }
      return out + event('response.output_text.delta', { item_id: item.id, output_index: textAt, content_index: 0, delta: text });
    },
    end() {
      let out = start() + closeText();
      for (const item of callItems(answer, names)) {
        const at = { item_id: item.id, output_index: output.length };
        if (item.type === 'function_call') {
          out += event('response.output_item.added', { output_index: output.length, item: { ...item, status: 'in_progress', arguments: '' } });
          out += event('response.function_call_arguments.delta', { ...at, delta: item.arguments });
          out += event('response.function_call_arguments.done', { ...at, arguments: item.arguments });
        } else out += event('response.output_item.added', { output_index: output.length, item: { ...item, status: 'in_progress' } });
        out += event('response.output_item.done', { output_index: output.length, item });
        output.push(item);
      }
      const { type, status, extra } = ending(answer);
      return out + event(type, { response: responseObject(answer, status, output, { ...extra, usage: usageOf(answer) }) });
    },
    fail(message: string) {
      return start() + event('response.failed', { response: responseObject(answer, 'failed', output, { error: { code: 'server_error', message } }) });
    },
  };
}

function wholeWriter(names: ToolNames): AnswerWriter {
  const answer = new AnswerSoFar();
  return {
    stream: false,
    write(chunk: ChatChunk) {
      answer.take(chunk);
      return '';
    },
    end() {
      const output = [...(answer.text ? [messageItem(answer, 'completed')] : []), ...callItems(answer, names)];
      const { status, extra } = ending(answer);
      return JSON.stringify(responseObject(answer, status, output, { ...extra, usage: usageOf(answer) }));
    },
  };
}

const ERROR_TYPES: Record<number, string> = { 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 429: 'rate_limit_error' };

export function responsesError(status: number, text: string): string {
  const message = errorMessageOf(text) ?? `The account answered ${status}.`;
  return JSON.stringify({ error: { message, type: ERROR_TYPES[status] ?? (status >= 500 ? 'server_error' : 'invalid_request_error'), code: null } });
}
