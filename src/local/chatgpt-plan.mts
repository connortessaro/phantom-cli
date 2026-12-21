/** Responses fields the ChatGPT plan refuses: https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations */
export const PLAN_REFUSES = ['background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation', 'multi_agent', 'prompt', 'prompt_cache_retention', 'safety_identifier', 'temperature', 'top_logprobs', 'top_p', 'truncation', 'user', 'previous_response_id'];

type Tool = { type?: unknown; name?: unknown };

const isLoose = (tool: Tool) => tool?.type === 'function' || tool?.type === 'custom';

/** The ChatGPT plan takes function and custom tools only inside a namespace (same page as {@link PLAN_REFUSES}). */
function groupLooseTools(tools: Tool[], namespace: { name: string; description: string }): Tool[] {
  const loose = tools.filter(isLoose);
  if (!loose.length) return tools;
  return [{ type: 'namespace', ...namespace, tools: loose } as Tool, ...tools.filter((tool) => !isLoose(tool))];
}

/**
 * Agents speak Chat Completions to phantom on this computer. The ChatGPT plan takes
 * only the Responses API at api.openai.com/v1/responses, with rules of its
 * own: https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
 *
 *   agent --Chat body-->         chatToPlanRequest --Responses request--> plan
 *   agent <--Chat chunks--       planStreamToChat  <--Responses events--- plan
 *   agent <--one chat.completion-- chunksToCompletion (when it sent stream:false)
 *   a plan answer that is not 200 --> classifyPlanError --> what the router does
 *
 * Field names come from the openai SDK's types (openai 7.57.0):
 * resources/responses/responses.d.ts for the Responses side and
 * resources/chat/completions/completions.d.ts for the Chat side.
 */

/**
 * The namespace the agent's function tools go in: the plan takes function
 * tools only inside one. The model's calls come back with `namespace` set; the
 * agent gets them without it, under the names it sent.
 */
export const TOOL_NAMESPACE = { name: 'agent', description: 'The tools of the coding agent that sent this request.' };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

function pick(from: Json, keys: string[]): Json {
  return Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]));
}

type PlanFunction = { type: 'function'; name: string } & Json;

export function chatToPlanRequest(body: Json, model: string): Json {
  const tools = functionTools(body.tools);
  const request: Json = { model, input: inputItems(body.messages, new Set(tools.map((tool) => tool.name))) };
  const { offered, choice } = toolChoice(body.tool_choice, tools);
  if (offered.length) request.tools = groupLooseTools(offered, TOOL_NAMESPACE);
  if (choice) request.tool_choice = choice;
  if (typeof body.parallel_tool_calls === 'boolean') request.parallel_tool_calls = body.parallel_tool_calls;
  if (typeof body.reasoning_effort === 'string') request.reasoning = { effort: body.reasoning_effort };
  const text = { ...textFormat(body.response_format), ...pick(body, ['verbosity']) };
  if (Object.keys(text).length) request.text = text;
  if (typeof body.prompt_cache_key === 'string') request.prompt_cache_key = body.prompt_cache_key;
  return { ...request, store: false, stream: true };
}

function functionTools(tools: unknown): PlanFunction[] {
  const out: PlanFunction[] = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    const fn = isObject(tool) && tool.type === 'function' && isObject(tool.function) ? tool.function : undefined;
    const name = str(fn?.name);
    if (fn && name) out.push({ type: 'function', name, ...pick(fn, ['description', 'parameters', 'strict']) });
  }
  return out;
}

/**
 * The tools to offer and the Responses `tool_choice`. `auto`, `none` and
 * `required` mean the same in both APIs. Responses names a forced function by
 * `name` alone, with no field for its namespace, so a Chat choice that names
 * one function (or an allowed_tools list) offers only those functions and sets
 * `required` (or the list's mode) instead.
 */
function toolChoice(choice: unknown, tools: PlanFunction[]): { offered: PlanFunction[]; choice?: string } {
  if (choice === 'auto' || choice === 'none' || choice === 'required') return { offered: tools, choice };
  const only = (names: unknown[]) => tools.filter((tool) => names.includes(tool.name));
  const nameOf = (ref: unknown) => (isObject(ref) && isObject(ref.function) ? ref.function.name : undefined);
  if (isObject(choice) && choice.type === 'function' && typeof nameOf(choice) === 'string') return { offered: only([nameOf(choice)]), choice: 'required' };
  const allowed = isObject(choice) && choice.type === 'allowed_tools' && isObject(choice.allowed_tools) ? choice.allowed_tools : {};
  if ((allowed.mode === 'auto' || allowed.mode === 'required') && Array.isArray(allowed.tools)) return { offered: only(allowed.tools.map(nameOf)), choice: allowed.mode };
  return { offered: tools };
}

function inputItems(messages: unknown, agentTools: Set<string>): Json[] {
  const items: Json[] = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isObject(message)) continue;
    switch (message.role) {
      case 'system':
      case 'developer':
        items.push({ type: 'message', role: 'developer', content: inputContent(message.content) });
        break;
      case 'user':
        items.push({ type: 'message', role: 'user', content: inputContent(message.content) });
        break;
      case 'assistant': {
        const text = textOf(message.content);
        if (text) items.push({ type: 'message', role: 'assistant', content: text });
        for (const raw of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
          const call = isObject(raw) ? raw : {};
          const fn = isObject(call.function) ? call.function : {};
          const name = str(fn.name) ?? '';
          items.push({ type: 'function_call', call_id: str(call.id) ?? '', name, ...(agentTools.has(name) && { namespace: TOOL_NAMESPACE.name }), arguments: str(fn.arguments) ?? '' });
        }
        break;
      }
      case 'tool':
        items.push({ type: 'function_call_output', call_id: str(message.tool_call_id) ?? '', output: textOf(message.content) });
        break;
    }
  }
  return items;
}

function inputContent(content: unknown): string | Json[] {
  if (!Array.isArray(content)) return str(content) ?? '';
  const parts: Json[] = [];
  for (const part of content) {
    const kind = isObject(part) ? part.type : undefined;
    if (kind === 'text') parts.push({ type: 'input_text', text: str(part.text) ?? '' });
    else if (kind === 'image_url' && isObject(part.image_url)) parts.push({ type: 'input_image', image_url: part.image_url.url, detail: part.image_url.detail ?? 'auto' });
    else if (kind === 'file' && isObject(part.file)) parts.push({ type: 'input_file', ...pick(part.file, ['file_data', 'file_id', 'filename']) });
  }
  return parts;
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return str(content) ?? '';
  return content.map((part) => (isObject(part) ? (str(part.text) ?? str(part.refusal) ?? '') : '')).join('');
}

function textFormat(format: unknown): Json {
  if (isObject(format) && (format.type === 'text' || format.type === 'json_object')) return { format: { type: format.type } };
  if (isObject(format) && format.type === 'json_schema' && isObject(format.json_schema)) {
    return { format: { type: 'json_schema', ...pick(format.json_schema, ['name', 'schema', 'strict', 'description']) } };
  }
  return {};
}

type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter';

type ToolCallDelta = { index: number; id?: string; type?: 'function'; function: { name?: string; arguments: string } };
type ChatDelta = { role?: 'assistant'; content?: string; refusal?: string; tool_calls?: ToolCallDelta[] };

type ChatUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
  completion_tokens_details?: { reasoning_tokens: number };
};

export type ChatChunk = {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: Array<{ index: number; delta: ChatDelta; finish_reason: FinishReason | null }>;
  usage?: ChatUsage;
};

export type StreamStep =
  | { state: 'streaming' | 'done'; chunks: ChatChunk[] }
  | { state: 'failed'; chunks: ChatChunk[]; error: PlanError | null };

export function planStreamToChat(opts: { model: string; includeUsage: boolean; created?: number; observeModel?: (model: unknown) => void }) {
  const head = { id: 'chatcmpl-phantom-local', created: opts.created ?? Math.floor(Date.now() / 1000), model: opts.model };
  let pending = '';
  let state: StreamStep['state'] = 'streaming';
  let error: PlanError | null = null;
  let out: ChatChunk[] = [];
  let started = false;
  const calls = new Map<number, { index: number; sent: string }>();

  function adopt(response: unknown) {
    if (started || !isObject(response)) return;
    if (typeof response.id === 'string') head.id = `chatcmpl-${response.id}`;
    if (typeof response.created_at === 'number') head.created = response.created_at;
    if (typeof response.model === 'string') head.model = response.model;
  }

  function send(delta: ChatDelta, finish: FinishReason | null = null) {
    out.push({ ...head, object: 'chat.completion.chunk', choices: [{ index: 0, delta: started ? delta : { role: 'assistant', ...delta }, finish_reason: finish }] });
    started = true;
  }

  function addArguments(call: { index: number; sent: string }, delta: string) {
    call.sent += delta;
    send({ tool_calls: [{ index: call.index, function: { arguments: delta } }] });
  }

  function seeCall(outputIndex: number, item: Json) {
    let call = calls.get(outputIndex);
    if (!call) {
      call = { index: calls.size, sent: '' };
      calls.set(outputIndex, call);
      send({ tool_calls: [{ index: call.index, id: str(item.call_id) ?? '', type: 'function', function: { name: str(item.name) ?? '', arguments: '' } }] });
    }
    const full = str(item.arguments) ?? '';
    if (full.length > call.sent.length && full.startsWith(call.sent)) addArguments(call, full.slice(call.sent.length));
  }

  function finish(reason: FinishReason, response: unknown) {
    adopt(response);
    send({}, reason);
    const usage = isObject(response) ? chatUsage(response.usage) : undefined;
    if (opts.includeUsage && usage) out.push({ ...head, object: 'chat.completion.chunk', choices: [], usage });
    state = 'done';
  }

  function fail(planError: unknown) {
    state = 'failed';
    error = classifyPlanError(200, { error: planError });
  }

  function handle(event: Json) {
    const outputIndex = typeof event.output_index === 'number' ? event.output_index : -1;
    const response = isObject(event.response) ? event.response : {};
    opts.observeModel?.(response.model);
    switch (event.type) {
      case 'response.created':
      case 'response.in_progress':
        return adopt(response);
      case 'response.output_text.delta':
        return send({ content: str(event.delta) ?? '' });
      case 'response.refusal.delta':
        return send({ refusal: str(event.delta) ?? '' });
      case 'response.output_item.added':
      case 'response.output_item.done':
        if (isObject(event.item) && event.item.type === 'function_call') seeCall(outputIndex, event.item);
        return;
      case 'response.function_call_arguments.delta': {
        const call = calls.get(outputIndex);
        if (call) addArguments(call, str(event.delta) ?? '');
        return;
      }
      case 'response.completed':
        return finish(calls.size ? 'tool_calls' : 'stop', response);
      case 'response.incomplete':
        return finish(isObject(response.incomplete_details) && response.incomplete_details.reason === 'content_filter' ? 'content_filter' : 'length', response);
      case 'response.failed':
        return fail(response.error);
      case 'error':
        return fail(isObject(event.error) ? event.error : event);
    }
  }

  function read(block: string) {
    const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (isObject(event)) handle(event);
  }

  const step = (): StreamStep => (state === 'failed' ? { state, chunks: out, error } : { state, chunks: out });

  return {
    feed(text: string): StreamStep {
      out = [];
      pending = (pending + text).replace(/\r\n/g, '\n');
      let end = pending.indexOf('\n\n');
      while (end >= 0 && state === 'streaming') {
        read(pending.slice(0, end));
        pending = pending.slice(end + 2);
        end = pending.indexOf('\n\n');
      }
      return step();
    },
    end(): StreamStep {
      out = [];
      if (state === 'streaming') read(pending);
      pending = '';
      if (state === 'streaming') state = 'failed';
      return step();
    },
  };
}

function chatUsage(usage: unknown): ChatUsage | undefined {
  if (!isObject(usage) || typeof usage.input_tokens !== 'number' || typeof usage.output_tokens !== 'number') return undefined;
  const cached = isObject(usage.input_tokens_details) ? usage.input_tokens_details.cached_tokens : undefined;
  const reasoning = isObject(usage.output_tokens_details) ? usage.output_tokens_details.reasoning_tokens : undefined;
  return {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    total_tokens: typeof usage.total_tokens === 'number' ? usage.total_tokens : usage.input_tokens + usage.output_tokens,
    ...(typeof cached === 'number' && { prompt_tokens_details: { cached_tokens: cached } }),
    ...(typeof reasoning === 'number' && { completion_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

type ChatToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };

type ChatCompletion = {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: { role: 'assistant'; content: string | null; refusal: string | null; tool_calls?: ChatToolCall[] };
    finish_reason: FinishReason | null;
    logprobs: null;
  }>;
  usage?: ChatUsage;
};

export function chunksToCompletion(chunks: ChatChunk[]): ChatCompletion {
  let content = '';
  let refusal = '';
  let finish: FinishReason | null = null;
  let usage: ChatUsage | undefined;
  const calls: ChatToolCall[] = [];
  for (const chunk of chunks) {
    if (chunk.usage) usage = chunk.usage;
    for (const { delta, finish_reason } of chunk.choices) {
      content += delta.content ?? '';
      refusal += delta.refusal ?? '';
      finish = finish_reason ?? finish;
      for (const part of delta.tool_calls ?? []) {
        const call = (calls[part.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
        call.id = part.id ?? call.id;
        call.function.name = part.function.name ?? call.function.name;
        call.function.arguments += part.function.arguments;
      }
    }
  }
  const { id, created, model } = chunks[0];
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: content === '' && calls.length ? null : content, refusal: refusal || null, ...(calls.length && { tool_calls: calls }) },
      finish_reason: finish,
      logprobs: null,
    }],
    ...(usage && { usage }),
  };
}

export async function readPlan(answer: Response, model: string, onChunk: (chunk: ChatChunk) => void, observeModel?: (model: unknown) => void): Promise<{ done: boolean; code: string | undefined; tokens: { in: number; out: number } | null }> {
  const translate = planStreamToChat({ model, includeUsage: true, observeModel });
  const decoder = new TextDecoder();
  let tokens: { in: number; out: number } | null = null;
  const take = (step: StreamStep): StreamStep => {
    for (const chunk of step.chunks) {
      if (chunk.usage) tokens = { in: chunk.usage.prompt_tokens, out: chunk.usage.completion_tokens };
      onChunk(chunk);
    }
    return step;
  };
  let step: StreamStep = { state: 'streaming', chunks: [] };
  try {
    for await (const piece of (answer.body ?? []) as AsyncIterable<Uint8Array>) {
      step = take(translate.feed(decoder.decode(piece, { stream: true })));
      if (step.state !== 'streaming') break;
    }
    if (step.state === 'streaming') step = take(translate.end());
  } catch {
    step = { state: 'failed', chunks: [], error: null };
  }
  return { done: step.state === 'done', code: step.state === 'failed' ? (step.error?.code ?? undefined) : undefined, tokens };
}

/**
 * What the router does with a plan answer that failed. `status` is the plan's
 * own (200 for a failure inside a stream); `code` is its `error.code`, when it
 * sent one. Never the message: the docs call it diagnostic text.
 *
 * - `next-entry`: this account can't serve now (usage limit, rate limit,
 *   server trouble). Try the next entry.
 * - `sign-in`: the plan did not accept this sign-in or this account (401/403).
 * - `refused`: the plan can't take this request. The same body will fail
 *   again; the account is fine.
 * - `pass-through`: anything else. Hand the agent the plan's answer.
 *
 * https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery
 */
type PlanError = { kind: 'next-entry' | 'sign-in' | 'refused' | 'pass-through'; status: number; code: string | null };

/**
 * Codes that mean "try another account". The first three are the plan's
 * (errors-and-recovery); `rate_limit_exceeded` and `insufficient_quota` are the
 * general API's, in case the plan sends them.
 */
const NEXT_ENTRY_CODES = new Set(['subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable', 'rate_limit_exceeded', 'insufficient_quota']);

/** The plan's codes for a sign-in, grant or account it did not accept (errors-and-recovery). They can also arrive inside a stream. */
const SIGN_IN_CODES = new Set(['subscription_sharing_invalid_user', 'subscription_sharing_user_not_eligible', 'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context']);

const REFUSED_CODE = 'subscription_sharing_unsupported_capability';

export function classifyPlanError(status: number, body: unknown): PlanError {
  const error = errorOf(body);
  const code = str(error.code)?.replace(/[\u0000-\u001f\u007f-\u009f]/g, '') || null;
  if (code === REFUSED_CODE) return { kind: 'refused', status, code };
  if (NEXT_ENTRY_CODES.has(code ?? '') || status === 429 || status >= 500) return { kind: 'next-entry', status, code };
  if (SIGN_IN_CODES.has(code ?? '') || status === 401 || status === 403) return { kind: 'sign-in', status, code };
  return { kind: 'pass-through', status, code };
}

function errorOf(body: unknown): Json {
  let parsed = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch {
      return {};
    }
  }
  return isObject(parsed) && isObject(parsed.error) ? parsed.error : {};
}

export function signInAdvice(error: { status: number; code: string | null }): string {
  const what = `${error.status}${error.code ? ` ${error.code}` : ''}`;
  if (error.code === 'subscription_sharing_user_not_eligible') {
    return `ChatGPT says plan use isn't available for this account, workspace or policy (${what}). Signing in again won't fix this; check the plan at https://chatgpt.com/settings.`;
  }
  if (error.code?.startsWith('chatpass_v2_')) {
    return `ChatGPT's permission check refused PHANTOM CLI's grant (${what}). Signing in again won't fix this; it is a problem in PHANTOM CLI, so report it.`;
  }
  if (error.status === 403) return `ChatGPT blocked plan use by a policy or region check (${what}). Signing in again won't fix this.`;
  return `ChatGPT did not accept the sign-in (${what}). Run phantom settings chatgpt login.`;
}

type UnusableSession = { kind: 'signed-out' | 'plan-off' | 'expired' } | { kind: 'refresh-failed'; reason: string };

export function sessionProblem(session: UnusableSession): string {
  switch (session.kind) {
    case 'signed-out':
      return 'Not signed in with ChatGPT. Run phantom settings chatgpt login.';
    case 'plan-off':
      return 'Signed in with ChatGPT, but without plan use. Run phantom settings chatgpt login and allow plan use.';
    case 'expired':
      return 'The ChatGPT sign-in is being refreshed by another phantom process. Try again in a moment.';
    case 'refresh-failed':
      return `The ChatGPT sign-in could not be used: ${session.reason}.`;
  }
}
