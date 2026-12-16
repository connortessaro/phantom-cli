import { describe, it, expect } from 'vitest';
import { PLAN_REFUSES } from '../../src/agents/proxy.mts';
import {
  TOOL_NAMESPACE,
  chatToPlanRequest,
  chunksToCompletion,
  classifyPlanError,
  planStreamToChat,
  readPlan,
  sessionProblem,
  signInAdvice,
  type ChatChunk,
} from '../../src/local/chatgpt-plan.mts';

/**
 * Where the shapes in these tests come from:
 * - plan rules (store, stream, refused fields, no system items, tools only in
 *   a namespace, error codes): https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
 *   and .../errors-and-recovery
 * - Responses event and item fields: the openai SDK types
 *   (resources/responses/responses.d.ts, openai 7.57.0)
 * - Chat Completions request, chunk and completion fields: the same SDK
 *   (resources/chat/completions/completions.d.ts)
 * A test marked "inferred" checks a choice no doc confirms.
 */

const MODEL = 'gpt-6.1-sol';

const sse = (event: { type: string } & Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

const pieces = (text: string, size: number) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

const exec = { type: 'function', function: { name: 'exec', description: 'Runs a command.', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] }, strict: false } };
const read = { type: 'function', function: { name: 'read_file', description: 'Reads a file.', parameters: { type: 'object', properties: { path: { type: 'string' } } } } };
const planExec = { type: 'function', name: 'exec', description: 'Runs a command.', parameters: exec.function.parameters, strict: false };
const planRead = { type: 'function', name: 'read_file', description: 'Reads a file.', parameters: read.function.parameters };
const namespaced = (...tools: unknown[]) => [{ type: 'namespace', name: TOOL_NAMESPACE.name, description: TOOL_NAMESPACE.description, tools }];

describe('chatToPlanRequest: a Chat Completions body to the request the ChatGPT plan takes', () => {
  it('plain text turn: system becomes developer, the target model replaces the agent\'s, store off and streaming on', () => {
    const request = chatToPlanRequest({ model: 'phantom', messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Hi' }], stream: false }, MODEL);
    expect(request).toEqual({
      model: MODEL,
      input: [
        { type: 'message', role: 'developer', content: 'Be brief.' },
        { type: 'message', role: 'user', content: 'Hi' },
      ],
      store: false,
      stream: true,
    });
  });

  it('multi-turn with a tool call and its output: function_call (namespaced) and function_call_output items, keyed by call_id', () => {
    const request = chatToPlanRequest({
      model: 'phantom',
      messages: [
        { role: 'developer', content: [{ type: 'text', text: 'Use tools.' }] },
        { role: 'user', content: 'List the files.' },
        { role: 'assistant', content: 'Looking.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'exec', arguments: '{"cmd":"ls"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'README.md' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] },
        { role: 'tool', tool_call_id: 'call_2', content: [{ type: 'text', text: '# Hi' }, { type: 'text', text: '\nthere' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'It says hi.' }] },
      ],
      tools: [exec, read],
    }, MODEL);
    expect(request.input).toEqual([
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Use tools.' }] },
      { type: 'message', role: 'user', content: 'List the files.' },
      { type: 'message', role: 'assistant', content: 'Looking.' },
      { type: 'function_call', call_id: 'call_1', name: 'exec', namespace: TOOL_NAMESPACE.name, arguments: '{"cmd":"ls"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'README.md' },
      { type: 'function_call', call_id: 'call_2', name: 'read_file', namespace: TOOL_NAMESPACE.name, arguments: '{"path":"README.md"}' },
      { type: 'function_call_output', call_id: 'call_2', output: '# Hi\nthere' },
      { type: 'message', role: 'assistant', content: 'It says hi.' },
    ]);
    expect(request.tools).toEqual(namespaced(planExec, planRead));
  });

  it('a history call to a tool the agent no longer sends gets no namespace (inferred: it names no tool in the namespace)', () => {
    const request = chatToPlanRequest({
      messages: [{ role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'gone', arguments: '{}' } }] }],
    }, MODEL);
    expect(request.input).toEqual([{ type: 'function_call', call_id: 'call_1', name: 'gone', arguments: '{}' }]);
    expect(request).not.toHaveProperty('tools');
  });

  it('images: image_url parts become input_image with their detail (auto when unset); files become input_file; audio is dropped', () => {
    const request = chatToPlanRequest({
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'What is this?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'low' } },
          { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
          { type: 'file', file: { filename: 'notes.pdf', file_data: 'data:application/pdf;base64,BBBB' } },
          { type: 'input_audio', input_audio: { data: 'CCCC', format: 'wav' } },
        ],
      }],
    }, MODEL);
    expect(request.input).toEqual([{
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'What is this?' },
        { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'low' },
        { type: 'input_image', image_url: 'https://example.com/cat.png', detail: 'auto' },
        { type: 'input_file', filename: 'notes.pdf', file_data: 'data:application/pdf;base64,BBBB' },
      ],
    }]);
  });

  it('tools: every function tool goes in one namespace; custom tools are left out', () => {
    const custom = { type: 'custom', custom: { name: 'patch', description: 'Edits.' } };
    const request = chatToPlanRequest({ messages: [], tools: [exec, custom, read] }, MODEL);
    expect(request.tools).toEqual(namespaced(planExec, planRead));
  });

  it('tool_choice: auto, none and required pass as they are', () => {
    for (const choice of ['auto', 'none', 'required']) {
      const request = chatToPlanRequest({ messages: [], tools: [exec, read], tool_choice: choice }, MODEL);
      expect(request.tool_choice).toBe(choice);
      expect(request.tools).toEqual(namespaced(planExec, planRead));
    }
  });

  it('tool_choice naming one function: only that function is offered and a call is required (inferred: Responses tool_choice has no namespace field)', () => {
    const request = chatToPlanRequest({
      messages: [{ role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'exec', arguments: '{}' } }] }],
      tools: [exec, read],
      tool_choice: { type: 'function', function: { name: 'read_file' } },
    }, MODEL);
    expect(request.tools).toEqual(namespaced(planRead));
    expect(request.tool_choice).toBe('required');
    expect(request.input).toEqual([{ type: 'function_call', call_id: 'call_1', name: 'exec', namespace: TOOL_NAMESPACE.name, arguments: '{}' }]);
  });

  it('tool_choice allowed_tools: only the listed functions are offered, with its mode', () => {
    const request = chatToPlanRequest({
      messages: [],
      tools: [exec, read],
      tool_choice: { type: 'allowed_tools', allowed_tools: { mode: 'auto', tools: [{ type: 'function', function: { name: 'exec' } }] } },
    }, MODEL);
    expect(request.tools).toEqual(namespaced(planExec));
    expect(request.tool_choice).toBe('auto');
  });

  it('a tool_choice it cannot read is left out', () => {
    const request = chatToPlanRequest({ messages: [], tools: [exec], tool_choice: { type: 'custom', custom: { name: 'patch' } } }, MODEL);
    expect(request).not.toHaveProperty('tool_choice');
  });

  it('fields the plan refuses or has no place for are left out; reasoning, format, verbosity, parallel calls and cache key are mapped', () => {
    const refusedOrUnmapped = {
      max_tokens: 10, max_completion_tokens: 10, temperature: 0.2, top_p: 1, user: 'u', metadata: { a: '1' }, safety_identifier: 's',
      prompt_cache_retention: '24h', moderation: { mode: 'auto' }, top_logprobs: 2, logprobs: true, n: 1, stop: ['x'], seed: 1,
      frequency_penalty: 0, presence_penalty: 0, logit_bias: {}, service_tier: 'priority', audio: {}, modalities: ['text'],
      prediction: {}, web_search_options: {}, functions: [], function_call: 'auto', prompt_cache_options: {},
    };
    const request = chatToPlanRequest({
      model: 'phantom',
      messages: [{ role: 'user', content: 'Hi' }],
      stream: true,
      stream_options: { include_usage: true },
      store: true,
      reasoning_effort: 'high',
      response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: { type: 'object' }, strict: true, description: 'One answer.' } },
      verbosity: 'low',
      parallel_tool_calls: false,
      prompt_cache_key: 'conv-1',
      ...refusedOrUnmapped,
    }, MODEL);
    expect(request).toEqual({
      model: MODEL,
      input: [{ type: 'message', role: 'user', content: 'Hi' }],
      reasoning: { effort: 'high' },
      text: { format: { type: 'json_schema', name: 'answer', schema: { type: 'object' }, strict: true, description: 'One answer.' }, verbosity: 'low' },
      parallel_tool_calls: false,
      prompt_cache_key: 'conv-1',
      store: false,
      stream: true,
    });
    for (const field of PLAN_REFUSES) expect(request).not.toHaveProperty(field);
  });

  it('response_format text and json_object map to text.format of the same type', () => {
    expect(chatToPlanRequest({ messages: [], response_format: { type: 'text' } }, MODEL).text).toEqual({ format: { type: 'text' } });
    expect(chatToPlanRequest({ messages: [], response_format: { type: 'json_object' } }, MODEL).text).toEqual({ format: { type: 'json_object' } });
    const unknown = chatToPlanRequest({ messages: [], response_format: { type: 'grammar' } }, MODEL);
    expect(unknown).not.toHaveProperty('text');
  });

  it('malformed parts from the agent are left empty or dropped, never thrown on', () => {
    const request = chatToPlanRequest({
      messages: [
        { role: 'user', content: 5 },
        { role: 'user', content: [null, { type: 'text' }] },
        { role: 'assistant', content: [null, { type: 'refusal', refusal: 'No.' }], tool_calls: [null] },
        { role: 'tool', content: null },
      ],
      tools: [null, 'exec', exec],
      tool_choice: { type: 'allowed_tools', allowed_tools: { mode: 'auto', tools: [null] } },
      response_format: 'json',
    }, MODEL);
    expect(request).toEqual({
      model: MODEL,
      input: [
        { type: 'message', role: 'user', content: '' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '' }] },
        { type: 'message', role: 'assistant', content: 'No.' },
        { type: 'function_call', call_id: '', name: '', arguments: '' },
        { type: 'function_call_output', call_id: '', output: '' },
      ],
      tool_choice: 'auto',
      store: false,
      stream: true,
    });
  });

  it('messages it cannot place (legacy function role, unknown role, not an object) are left out', () => {
    const request = chatToPlanRequest({ messages: [{ role: 'function', name: 'f', content: 'x' }, { role: 'robot', content: 'x' }, 'nope', { role: 'function', name: 'g', content: 'y' }] }, MODEL);
    expect(request.input).toEqual([]);
  });
});

const textEvents = [
  sse({ type: 'response.created', sequence_number: 0, response: { id: 'resp_1', object: 'response', created_at: 1_800_000_000, model: MODEL, status: 'in_progress', output: [] } }),
  sse({ type: 'response.in_progress', sequence_number: 1, response: { id: 'resp_1', object: 'response', created_at: 1_800_000_000, model: MODEL, status: 'in_progress', output: [] } }),
  sse({ type: 'response.output_item.added', sequence_number: 2, output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } }),
  sse({ type: 'response.reasoning_summary_text.delta', sequence_number: 3, output_index: 0, item_id: 'rs_1', summary_index: 0, delta: 'thinking' }),
  sse({ type: 'response.output_item.added', sequence_number: 4, output_index: 1, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } }),
  sse({ type: 'response.output_text.delta', sequence_number: 5, output_index: 1, item_id: 'msg_1', content_index: 0, delta: 'Hel', logprobs: [] }),
  sse({ type: 'response.output_text.delta', sequence_number: 6, output_index: 1, item_id: 'msg_1', content_index: 0, delta: 'lo', logprobs: [] }),
  ': keep-alive\n\n',
];
const usage = { input_tokens: 12, output_tokens: 3, total_tokens: 15, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 1 } };
const completed = (output: unknown[] = []) => sse({ type: 'response.completed', sequence_number: 99, response: { id: 'resp_1', object: 'response', created_at: 1_800_000_000, model: MODEL, status: 'completed', output, usage } });
const head = { id: 'chatcmpl-resp_1', object: 'chat.completion.chunk', created: 1_800_000_000, model: MODEL };
const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) => ({ ...head, choices: [{ index: 0, delta, finish_reason }] });
const chatUsage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 1 } };

function run(parts: string[], includeUsage = false) {
  const stream = planStreamToChat({ model: 'phantom', includeUsage });
  const chunks: ChatChunk[] = [];
  let state = '';
  for (const part of parts) {
    const step = stream.feed(part);
    chunks.push(...step.chunks);
    state = step.state;
  }
  const end = stream.end();
  chunks.push(...end.chunks);
  return { chunks, state, end };
}

describe('planStreamToChat: the plan\'s server-sent events to Chat Completions chunks', () => {
  it('streamed text becomes content deltas, reasoning is skipped, completion ends with finish_reason stop', () => {
    const { chunks, state, end } = run([...textEvents, completed()]);
    expect(chunks).toEqual([
      chunk({ role: 'assistant', content: 'Hel' }),
      chunk({ content: 'lo' }),
      chunk({}, 'stop'),
    ]);
    expect(state).toBe('done');
    expect(end).toEqual({ state: 'done', chunks: [] });
  });

  it('no usage chunk unless the agent asked with stream_options.include_usage', () => {
    expect(run([...textEvents, completed()], false).chunks.some((c) => 'usage' in c)).toBe(false);
    const asked = run([...textEvents, completed()], true).chunks;
    expect(asked.at(-1)).toEqual({ ...head, choices: [], usage: chatUsage });
    expect(asked.at(-2)).toEqual(chunk({}, 'stop'));
  });

  it('a streamed function call becomes tool_calls deltas with the namespace stripped, with events split mid-line', () => {
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_9', name: 'exec', namespace: TOOL_NAMESPACE.name, arguments: '{"cmd":"ls"}', status: 'completed' };
    const second = { type: 'function_call', id: 'fc_2', call_id: 'call_10', name: 'read_file', namespace: TOOL_NAMESPACE.name, arguments: '{"path":"a"}', status: 'completed' };
    const text = [
      textEvents[0],
      sse({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...call, arguments: '', status: 'in_progress' } }),
      sse({ type: 'response.function_call_arguments.delta', sequence_number: 2, output_index: 0, item_id: 'fc_1', delta: '{"cmd":' }),
      sse({ type: 'response.function_call_arguments.delta', sequence_number: 3, output_index: 0, item_id: 'fc_1', delta: '"ls"}' }),
      sse({ type: 'response.function_call_arguments.done', sequence_number: 4, output_index: 0, item_id: 'fc_1', name: 'exec', arguments: '{"cmd":"ls"}' }),
      sse({ type: 'response.output_item.done', sequence_number: 5, output_index: 0, item: call }),
      sse({ type: 'response.output_item.done', sequence_number: 6, output_index: 1, item: second }),
      completed([call, second]),
    ].join('');
    const { chunks, state } = run(pieces(text, 7), true);
    expect(state).toBe('done');
    expect(chunks).toEqual([
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_9', type: 'function', function: { name: 'exec', arguments: '' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"cmd":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] }),
      chunk({ tool_calls: [{ index: 1, id: 'call_10', type: 'function', function: { name: 'read_file', arguments: '' } }] }),
      chunk({ tool_calls: [{ index: 1, function: { arguments: '{"path":"a"}' } }] }),
      chunk({}, 'tool_calls'),
      { ...head, choices: [], usage: chatUsage },
    ]);
  });

  it('CRLF line ends and an event with no blank line before the stream ends are still read', () => {
    const text = [...textEvents, completed()].join('').replace(/\n/g, '\r\n').replace(/\r\n\r\n$/, '');
    const { chunks, state, end } = run([text]);
    expect(state).toBe('streaming');
    expect(end.state).toBe('done');
    expect(chunks.at(-1)).toEqual(chunk({}, 'stop'));
  });

  it('finish reasons: cut off by the output limit is length, by the content filter is content_filter', () => {
    const incomplete = (reason: string) => sse({ type: 'response.incomplete', sequence_number: 9, response: { id: 'resp_1', object: 'response', created_at: 1_800_000_000, model: MODEL, status: 'incomplete', incomplete_details: { reason }, output: [] } });
    expect(run([...textEvents, incomplete('max_output_tokens')]).chunks.at(-1)).toEqual(chunk({}, 'length'));
    expect(run([...textEvents, incomplete('content_filter')]).chunks.at(-1)).toEqual(chunk({}, 'content_filter'));
  });

  it('a refusal streams as delta.refusal', () => {
    const { chunks } = run([textEvents[0], sse({ type: 'response.refusal.delta', sequence_number: 1, output_index: 0, item_id: 'msg_1', content_index: 0, delta: 'No.' }), completed()]);
    expect(chunks[0]).toEqual(chunk({ role: 'assistant', refusal: 'No.' }));
  });

  it('response.failed with a usage-limit code is a failure the router rests the account for (docs: Models and inference)', () => {
    const failed = sse({ type: 'response.failed', sequence_number: 7, response: { id: 'resp_1', status: 'failed', error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' }, output: [] } });
    const stream = planStreamToChat({ model: 'phantom', includeUsage: false });
    expect(stream.feed(textEvents[0]).chunks).toEqual([]);
    expect(stream.feed(failed)).toEqual({ state: 'failed', chunks: [], error: { kind: 'next-entry', status: 200, code: 'subscription_sharing_usage_limit_exceeded' } });
    expect(stream.feed(completed())).toEqual({ state: 'failed', chunks: [], error: expect.objectContaining({ kind: 'next-entry' }) });
    expect(stream.end().state).toBe('failed');
  });

  it('an error event is a failure that carries its code', () => {
    const { end, state } = run([...textEvents, sse({ type: 'error', sequence_number: 7, code: 'subscription_sharing_unsupported_capability', message: 'no', param: 'tools' })]);
    expect(state).toBe('failed');
    expect(end).toEqual({ state: 'failed', chunks: [], error: { kind: 'refused', status: 200, code: 'subscription_sharing_unsupported_capability' } });
  });

  it('an error event that nests its error, then response.failed, as the plan sends a spent usage limit, carries the code', () => {
    const limit = { type: 'invalid_request_error', param: null, code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' };
    const { end, state } = run([
      sse({ type: 'response.created', sequence_number: 0, response: { id: 'resp_1', status: 'in_progress', output: [] } }),
      sse({ type: 'error', sequence_number: 3, error: limit }),
      sse({ type: 'response.failed', sequence_number: 4, response: { id: 'resp_1', status: 'failed', error: limit, output: [] } }),
    ]);
    expect(state).toBe('failed');
    expect(end).toEqual({ state: 'failed', chunks: [], error: { kind: 'next-entry', status: 200, code: 'subscription_sharing_usage_limit_exceeded' } });
  });

  it('a stream that ends before response.completed is a failure with no error, so the server breaks the agent\'s connection (docs: Models and inference)', () => {
    const { chunks, end } = run(textEvents);
    expect(chunks).toHaveLength(2);
    expect(end).toEqual({ state: 'failed', chunks: [], error: null });
  });

  it('events with no JSON, no type, or [DONE] are skipped; chunks before response.created use the agent\'s model', () => {
    const { chunks, end } = run(['data: not json\n\n', 'data: {"no":"type"}\n\n', 'event: ping\n\n', sse({ type: 'response.output_text.delta', delta: 'x' }), 'data: [DONE]\n\n']);
    expect(chunks).toEqual([{ id: 'chatcmpl-phantom-local', object: 'chat.completion.chunk', created: expect.any(Number), model: 'phantom', choices: [{ index: 0, delta: { role: 'assistant', content: 'x' }, finish_reason: null }] }]);
    expect(end.state).toBe('failed');
  });

  it('malformed events from the plan are read as far as they go: JSON that is not an object, a response with no id, usage with no details, a call with no fields', () => {
    const { chunks } = run([
      'data: 42\n\n',
      sse({ type: 'response.created', response: { status: 'in_progress' } }),
      sse({ type: 'response.output_text.delta' }),
      sse({ type: 'response.output_item.added', item: { type: 'function_call' } }),
      sse({ type: 'response.completed', response: { usage: { input_tokens: 5, output_tokens: 2 } } }),
    ], true);
    const plain = { id: 'chatcmpl-phantom-local', object: 'chat.completion.chunk', created: expect.any(Number), model: 'phantom' };
    expect(chunks).toEqual([
      { ...plain, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
      { ...plain, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: '', type: 'function', function: { name: '', arguments: '' } }] }, finish_reason: null }] },
      { ...plain, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { ...plain, choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
    ]);
  });

  it("output_item.done sends only the arguments the agent hasn't had, and nothing when they don't continue what it has", () => {
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_9', name: 'exec', namespace: TOOL_NAMESPACE.name, status: 'completed' };
    const started = [
      textEvents[0],
      sse({ type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '', status: 'in_progress' } }),
      sse({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: '{"cmd":' }),
    ];
    const argumentsSent = (done: string) =>
      run([...started, sse({ type: 'response.output_item.done', output_index: 0, item: { ...call, arguments: done } }), completed()])
        .chunks.flatMap((c) => c.choices[0]?.delta.tool_calls ?? [])
        .map((part) => part.function.arguments);
    expect(argumentsSent('{"cmd":"ls"}')).toEqual(['', '{"cmd":', '"ls"}']);
    expect(argumentsSent('{"path":"README.md"}')).toEqual(['', '{"cmd":']);
  });

  it('argument deltas for a call it never saw start are skipped', () => {
    const { chunks } = run([textEvents[0], sse({ type: 'response.function_call_arguments.delta', output_index: 3, item_id: 'fc_x', delta: '{}' }), completed()]);
    expect(chunks).toEqual([chunk({ role: 'assistant' }, 'stop')]);
  });
});

describe('chunksToCompletion: one chat.completion for an agent that sent stream:false', () => {
  it('text and tool calls fold into one message, with finish_reason and usage', () => {
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_9', name: 'exec', namespace: TOOL_NAMESPACE.name, arguments: '{"cmd":"ls"}', status: 'completed' };
    const { chunks } = run([
      ...textEvents,
      sse({ type: 'response.output_item.added', output_index: 2, item: { ...call, arguments: '' } }),
      sse({ type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_1', delta: '{"cmd":"ls"}' }),
      completed([call]),
    ], true);
    expect(chunksToCompletion(chunks)).toEqual({
      id: 'chatcmpl-resp_1',
      object: 'chat.completion',
      created: 1_800_000_000,
      model: MODEL,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'Hello', refusal: null, tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'exec', arguments: '{"cmd":"ls"}' } }] },
        finish_reason: 'tool_calls',
        logprobs: null,
      }],
      usage: chatUsage,
    });
  });

  it('a tool-call-only answer has content null; a plain answer has no tool_calls', () => {
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_9', name: 'exec', arguments: '{}', status: 'completed' };
    const toolOnly = chunksToCompletion(run([textEvents[0], sse({ type: 'response.output_item.done', output_index: 0, item: call }), completed([call])]).chunks);
    expect(toolOnly.choices[0].message.content).toBeNull();
    const plain = chunksToCompletion(run([...textEvents, completed()]).chunks);
    expect(plain.choices[0].message).toEqual({ role: 'assistant', content: 'Hello', refusal: null });
    expect(plain).not.toHaveProperty('usage');
  });
});

describe('readPlan: a plan answer read to its end, each Chat chunk handed on as it arrives', () => {
  const answer = (parts: string[]) => new Response(parts.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });

  it('a finished answer is done, with the tokens its usage reported', async () => {
    const chunks: ChatChunk[] = [];
    const read = await readPlan(answer([...textEvents, completed()]), 'phantom', (one) => chunks.push(one));
    expect(read).toEqual({ done: true, code: undefined, tokens: { in: 12, out: 3 } });
    expect(chunksToCompletion(chunks).choices[0].message.content).toBe('Hello');
  });

  it('a usage limit partway through is not done, and carries its code', async () => {
    const failed = sse({ type: 'response.failed', sequence_number: 7, response: { id: 'resp_1', status: 'failed', error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' }, output: [] } });
    expect(await readPlan(answer([...textEvents, failed]), 'phantom', () => {})).toEqual({ done: false, code: 'subscription_sharing_usage_limit_exceeded', tokens: null });
  });
});

describe('classifyPlanError: what the router does with a plan answer that is not 200', () => {
  it('429 usage limit: next entry, keeping the code', () => {
    const body = { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } };
    expect(classifyPlanError(429, body)).toEqual({ kind: 'next-entry', status: 429, code: 'subscription_sharing_usage_limit_exceeded' });
  });

  it('5xx (admission 503 with a detail body, usage unavailable) and rate-limit codes: next entry', () => {
    expect(classifyPlanError(503, { detail: 'Direct routing unavailable' })).toEqual({ kind: 'next-entry', status: 503, code: null });
    expect(classifyPlanError(503, { error: { code: 'subscription_sharing_usage_unavailable' } })).toEqual(expect.objectContaining({ kind: 'next-entry', code: 'subscription_sharing_usage_unavailable' }));
    expect(classifyPlanError(500, 'Internal Server Error')).toEqual(expect.objectContaining({ kind: 'next-entry', status: 500, code: null }));
    expect(classifyPlanError(400, { error: { code: 'rate_limit_exceeded' } })).toEqual(expect.objectContaining({ kind: 'next-entry', status: 400 }));
    expect(classifyPlanError(400, { error: { code: 'insufficient_quota' } })).toEqual(expect.objectContaining({ kind: 'next-entry' }));
  });

  it('401 and 403: sign-in, keeping the code', () => {
    expect(classifyPlanError(401, { error: { code: 'subscription_sharing_invalid_user' } })).toEqual({ kind: 'sign-in', status: 401, code: 'subscription_sharing_invalid_user' });
    expect(classifyPlanError(403, { error: { code: 'subscription_sharing_user_not_eligible' } })).toEqual({ kind: 'sign-in', status: 403, code: 'subscription_sharing_user_not_eligible' });
    expect(classifyPlanError(403, '{"detail":"region"}')).toEqual({ kind: 'sign-in', status: 403, code: null });
  });

  it('400 unsupported capability: refused', () => {
    expect(classifyPlanError(400, JSON.stringify({ error: { type: 'invalid_request_error', code: 'subscription_sharing_unsupported_capability', param: 'tools' } }))).toEqual({ kind: 'refused', status: 400, code: 'subscription_sharing_unsupported_capability' });
  });

  it('anything else passes through with its status', () => {
    expect(classifyPlanError(400, { error: { code: 'invalid_value', param: 'input' } })).toEqual({ kind: 'pass-through', status: 400, code: 'invalid_value' });
    expect(classifyPlanError(404, null)).toEqual({ kind: 'pass-through', status: 404, code: null });
    expect(classifyPlanError(422, 'not json')).toEqual({ kind: 'pass-through', status: 422, code: null });
  });
});

describe('signInAdvice and sessionProblem: what the person is told', () => {
  it('only a sign-in the plan could not validate says to sign in again; a 403 says signing in will not help', () => {
    expect(signInAdvice({ status: 401, code: 'subscription_sharing_invalid_user' })).toBe('ChatGPT did not accept the sign-in (401 subscription_sharing_invalid_user). Run phantom settings chatgpt login.');
    expect(signInAdvice({ status: 401, code: null })).toBe('ChatGPT did not accept the sign-in (401). Run phantom settings chatgpt login.');
    expect(signInAdvice({ status: 403, code: 'subscription_sharing_user_not_eligible' })).toMatch(/plan use isn't available .* Signing in again won't fix this/);
    expect(signInAdvice({ status: 403, code: 'chatpass_v2_scope_not_authorized' })).toMatch(/permission check refused Phantom CLI's grant \(403 chatpass_v2_scope_not_authorized\)\. Signing in again won't fix this/);
    expect(signInAdvice({ status: 403, code: null })).toBe("ChatGPT blocked plan use by a policy or region check (403). Signing in again won't fix this.");
  });

  it('each unusable sign-in names what to do', () => {
    expect(sessionProblem({ kind: 'signed-out' })).toMatch(/Not signed in .* phantom settings chatgpt login/);
    expect(sessionProblem({ kind: 'plan-off' })).toMatch(/allow plan use/);
    expect(sessionProblem({ kind: 'expired' })).toMatch(/another phantom process/);
    expect(sessionProblem({ kind: 'refresh-failed', reason: 'could not reach auth.openai.com' })).toBe('The ChatGPT sign-in could not be used: could not reach auth.openai.com.');
  });
});
