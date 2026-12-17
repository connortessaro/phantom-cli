import { describe, it, expect } from 'vitest';
import { RESPONSES, responsesError, responsesToChat } from '../../src/local/responses-api.mts';
import type { ChatChunk } from '../../src/local/chatgpt-plan.mts';
import { responsesResult, sseEvents } from '../helpers/agent-answers.ts';

const execCommand = { type: 'function', name: 'exec_command', description: 'Runs a command.', strict: false, parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } };
const spawnAgent = { type: 'function', name: 'spawn_agent', description: 'Starts a helper.', parameters: { type: 'object', properties: { task: { type: 'string' } } } };
const multiAgent = { type: 'namespace', name: 'multi_agent_v1', description: 'Helpers.', tools: [spawnAgent] };

const chunk = (delta: ChatChunk['choices'][number]['delta'], finish: ChatChunk['choices'][number]['finish_reason'] = null): ChatChunk => ({
  id: 'chatcmpl-r1',
  object: 'chat.completion.chunk',
  created: 1_800_000_000,
  model: 'glm-5.4',
  choices: [{ index: 0, delta, finish_reason: finish }],
});

const usage: ChatChunk = { ...chunk({}), choices: [], usage: { prompt_tokens: 900, completion_tokens: 30, total_tokens: 930, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens_details: { reasoning_tokens: 12 } } };

function answered(chunks: ChatChunk[], body: Record<string, unknown> = { stream: true, tools: [execCommand, multiAgent] }): string {
  const { writer } = RESPONSES.request(body);
  return chunks.map((c) => writer.write(c)).join('') + writer.end();
}

describe('responsesToChat: a Codex request to the Chat Completions body phantom routes', () => {
  it("Codex's first turn: developer and user messages, its function tools and the ones inside a namespace, and nothing the account can't run", () => {
    const { chat } = responsesToChat({
      model: 'phantom',
      stream: true,
      store: false,
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: 'thread-1',
      client_metadata: { a: 1 },
      reasoning: { summary: 'auto' },
      tool_choice: 'auto',
      parallel_tool_calls: true,
      tools: [execCommand, multiAgent, { type: 'web_search' }, { type: 'custom', name: 'apply_patch', format: { type: 'grammar' } }],
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are a coding agent running in the Codex CLI.' }] },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<skills>' }, { type: 'input_text', text: '<permissions>' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context/>' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'List the files.' }] },
      ],
    });
    expect(chat).toEqual({
      model: 'phantom',
      messages: [
        { role: 'system', content: 'You are a coding agent running in the Codex CLI.\n\n<skills><permissions>' },
        { role: 'user', content: '<environment_context/>' },
        { role: 'user', content: 'List the files.' },
      ],
      stream: true,
      stream_options: { include_usage: true },
      tools: [
        { type: 'function', function: { name: 'exec_command', description: 'Runs a command.', parameters: execCommand.parameters } },
        { type: 'function', function: { name: 'multi_agent_v1__spawn_agent', description: 'Starts a helper.', parameters: spawnAgent.parameters } },
      ],
      tool_choice: 'auto',
      parallel_tool_calls: true,
    });
  });

  it('history: a later developer message joins the system text, text then calls make one assistant message, each output a tool message, and images from outputs follow the outputs', () => {
    const { chat } = responsesToChat({
      instructions: 'Be careful.',
      tools: [execCommand, multiAgent],
      input: [
        { role: 'user', content: 'Look at the screenshot and run ls.' },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Approvals are off now.' }] },
        { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'x' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Sure.' }] },
        { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: '{"cmd":"ls"}' },
        { type: 'function_call', call_id: 'c2', name: 'spawn_agent', namespace: 'multi_agent_v1', arguments: '{"task":"t"}' },
        { type: 'function_call_output', call_id: 'c1', output: 'a.txt' },
        { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_text', text: 'helper says hi' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' }] },
        { type: 'function_call', call_id: 'c3', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
        { type: 'function_call_output', call_id: 'c3', output: [{ type: 'input_image', image_url: 'https://example.com/x.png' }] },
      ],
    });
    expect(chat.messages).toEqual([
      { role: 'system', content: 'Be careful.\n\nApprovals are off now.' },
      { role: 'user', content: 'Look at the screenshot and run ls.' },
      { role: 'assistant', content: 'Sure.', tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"ls"}' } },
        { id: 'c2', type: 'function', function: { name: 'multi_agent_v1__spawn_agent', arguments: '{"task":"t"}' } },
      ] },
      { role: 'tool', tool_call_id: 'c1', content: 'a.txt' },
      { role: 'tool', tool_call_id: 'c2', content: 'helper says hi' },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c3', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"pwd"}' } }] },
      { role: 'tool', tool_call_id: 'c3', content: '' },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/x.png' } }] },
    ]);
  });

  it('a user message with images and files keeps them as parts; a plain string input is one user message', () => {
    expect(responsesToChat({ input: 'hi' }).chat.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(responsesToChat({ input: [{ role: 'user', content: [
      { type: 'input_text', text: 'What is this?' },
      { type: 'input_image', image_url: 'data:image/png;base64,BBBB' },
      { type: 'input_file', filename: 'a.pdf', file_data: 'data:application/pdf;base64,JVBER' },
      { type: 'mystery' },
    ] }, { type: 'message', role: 'critic', content: 'x' }, 7] }).chat.messages).toEqual([
      { role: 'user', content: [
        { type: 'text', text: 'What is this?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } },
        { type: 'file', file: { file_data: 'data:application/pdf;base64,JVBER', filename: 'a.pdf' } },
      ] },
    ]);
  });

  it('tool_choice, sampling, max_output_tokens, reasoning effort and a JSON format carry over', () => {
    const base = { input: 'hi', tools: [execCommand, multiAgent] };
    expect(responsesToChat({ ...base, tool_choice: 'required', parallel_tool_calls: false }).chat).toMatchObject({ tool_choice: 'required', parallel_tool_calls: false });
    expect(responsesToChat({ ...base, tool_choice: { type: 'function', name: 'spawn_agent', namespace: 'multi_agent_v1' } }).chat.tool_choice).toEqual({ type: 'function', function: { name: 'multi_agent_v1__spawn_agent' } });
    expect(responsesToChat({ ...base, tool_choice: { type: 'allowed_tools' } }).chat).not.toHaveProperty('tool_choice');
    expect(responsesToChat({ input: 'hi', tool_choice: 'required' }).chat).not.toHaveProperty('tool_choice');
    expect(responsesToChat({ ...base, max_output_tokens: 500, temperature: 0.1, top_p: 0.5, reasoning: { effort: 'high' } }).chat).toMatchObject({ max_completion_tokens: 500, temperature: 0.1, top_p: 0.5, reasoning_effort: 'high' });
    expect(responsesToChat({ ...base, reasoning: { effort: 'none' } }).chat).not.toHaveProperty('reasoning_effort');
    expect(responsesToChat({ ...base, text: { format: { type: 'json_schema', name: 'out', schema: { type: 'object' }, strict: true } } }).chat.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object' }, strict: true } });
    expect(responsesToChat({ ...base, text: { format: { type: 'json_object' } } }).chat.response_format).toEqual({ type: 'json_object' });
    expect(responsesToChat({ ...base, text: { format: { type: 'text' } } }).chat).not.toHaveProperty('response_format');
    expect(responsesToChat({ input: 'hi', tools: [{ type: 'function', name: 'bare' }] }).chat.tools).toEqual([{ type: 'function', function: { name: 'bare', parameters: { type: 'object', properties: {} } } }]);
  });
});

describe('the answer back to Codex', () => {
  it('streamed: text streams, then each call whole under its own namespace, then response.completed with the usage', () => {
    const result = responsesResult(sseEvents(answered([
      chunk({ role: 'assistant', content: 'Running ' }),
      chunk({ content: 'it.' }),
      chunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] }),
      chunk({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'multi_agent_v1__spawn_agent', arguments: '{"task":"t"}' } }] }),
      chunk({}, 'tool_calls'),
      usage,
    ])));
    expect(result.text).toBe('Running it.');
    expect(result.items).toEqual([
      { id: 'msg_r1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'Running it.', annotations: [] }] },
      { id: 'fc_0_call_a', type: 'function_call', status: 'completed', call_id: 'call_a', name: 'exec_command', arguments: '{"cmd":"ls"}' },
      { id: 'fc_1_call_b', type: 'function_call', status: 'completed', call_id: 'call_b', name: 'spawn_agent', namespace: 'multi_agent_v1', arguments: '{"task":"t"}' },
    ]);
    expect(result.response).toEqual({
      id: 'resp_r1',
      object: 'response',
      created_at: 1_800_000_000,
      status: 'completed',
      model: 'glm-5.4',
      output: result.items,
      usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 800 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 12 }, total_tokens: 930 },
    });
    expect(result.types).toEqual([
      'response.created', 'response.in_progress',
      'response.output_item.added', 'response.content_part.added', 'response.output_text.delta', 'response.output_text.delta',
      'response.output_text.done', 'response.content_part.done', 'response.output_item.done',
      'response.output_item.added', 'response.function_call_arguments.delta', 'response.function_call_arguments.done', 'response.output_item.done',
      'response.output_item.added', 'response.function_call_arguments.delta', 'response.function_call_arguments.done', 'response.output_item.done',
      'response.completed',
    ]);
  });

  it('a cut or filtered answer ends response.incomplete with the reason; an empty one still completes', () => {
    expect(responsesResult(sseEvents(answered([chunk({ content: 'Part' }, 'length')]))).response).toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } });
    expect(responsesResult(sseEvents(answered([chunk({ refusal: 'No.' }, 'content_filter')]))).response).toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'content_filter' } });
    expect(responsesResult(sseEvents(answered([]))).response).toMatchObject({ id: 'resp_phantom-local', status: 'completed', output: [] });
  });

  it('a stream that breaks ends with response.failed, which Codex retries', () => {
    const { writer } = RESPONSES.request({ stream: true });
    if (!writer.stream) throw new Error('expected a streaming writer');
    const result = responsesResult(sseEvents(writer.write(chunk({ content: 'Hal' })) + writer.fail('Account "zai" stopped before it finished the answer.')));
    expect(result.response).toMatchObject({ status: 'failed', error: { code: 'server_error', message: 'Account "zai" stopped before it finished the answer.' } });
    expect(result.types.at(-1)).toBe('response.failed');
  });

  it('not streamed: one response object with the items', () => {
    const body = JSON.parse(answered([chunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'exec_command', arguments: '{}' } }] }, 'tool_calls')], { tools: [execCommand] }));
    expect(body).toMatchObject({ object: 'response', status: 'completed', output: [{ type: 'function_call', call_id: 'call_a', name: 'exec_command', arguments: '{}' }] });
    expect(JSON.parse(answered([chunk({ content: 'Hi.' }, 'stop')], {})).output).toEqual([{ id: 'msg_r1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'Hi.', annotations: [] }] }]);
  });
});

describe("Codex's tool search (the shapes Codex 0.178.0 sends when its model metadata has supports_search_tool)", () => {
  const toolSearch = {
    type: 'tool_search',
    execution: 'client',
    description: '# Tool discovery\n\nSearches over deferred tool metadata with BM25 and exposes matching tools for the next model call.',
    parameters: { type: 'object', properties: { limit: { type: 'number', description: 'Maximum number of tools to return. Defaults to 8.' }, query: { type: 'string', description: 'Search query for deferred tools.' } }, required: ['query'], additionalProperties: false },
  };
  const tool7 = { type: 'function', name: 'tool_7', description: 'Fake tool number 7.', strict: false, defer_loading: true, parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] } };
  const searchCall = { type: 'tool_search_call', id: 'ts_1', call_id: 'call_search_1', status: 'completed', execution: 'client', arguments: { query: 'fake tool number 7', limit: 3 } };
  const searchOutput = { type: 'tool_search_output', id: 'tso_1', call_id: 'call_search_1', status: 'completed', execution: 'client', tools: [{ type: 'namespace', name: 'mcp__fake', description: 'Tools in the mcp__fake namespace.', tools: [tool7] }] };

  it('the tool_search tool reaches the account as a function, and nothing deferred is sent before a search loads it', () => {
    const { chat } = responsesToChat({ input: 'use tool 7', tools: [execCommand, toolSearch] });
    expect(chat.tools).toEqual([
      { type: 'function', function: { name: 'exec_command', description: 'Runs a command.', parameters: execCommand.parameters } },
      { type: 'function', function: { name: 'tool_search', description: toolSearch.description, parameters: toolSearch.parameters } },
    ]);
  });

  it("a search and its output become a tool call and its result naming the loaded tools, and the loaded tools join the account's tools", () => {
    const { chat } = responsesToChat({ input: [{ role: 'user', content: 'use tool 7' }, searchCall, searchOutput], tools: [execCommand, toolSearch] });
    expect(chat.messages).toEqual([
      { role: 'user', content: 'use tool 7' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_search_1', type: 'function', function: { name: 'tool_search', arguments: '{"query":"fake tool number 7","limit":3}' } }] },
      { role: 'tool', tool_call_id: 'call_search_1', content: 'mcp__fake__tool_7' },
    ]);
    expect(chat.tools).toEqual([
      { type: 'function', function: { name: 'exec_command', description: 'Runs a command.', parameters: execCommand.parameters } },
      { type: 'function', function: { name: 'tool_search', description: toolSearch.description, parameters: toolSearch.parameters } },
      { type: 'function', function: { name: 'mcp__fake__tool_7', description: 'Fake tool number 7.', parameters: tool7.parameters } },
    ]);
  });

  it('a call to a loaded tool goes back to Codex under its namespace', () => {
    const result = responsesResult(sseEvents(answered(
      [chunk({ tool_calls: [{ index: 0, id: 'call_7', type: 'function', function: { name: 'mcp__fake__tool_7', arguments: '{"value":"hi"}' } }] }, 'tool_calls')],
      { stream: true, input: [searchCall, searchOutput], tools: [toolSearch] },
    )));
    expect(result.items).toEqual([{ id: 'fc_0_call_7', type: 'function_call', status: 'completed', call_id: 'call_7', name: 'tool_7', namespace: 'mcp__fake', arguments: '{"value":"hi"}' }]);
  });

  it("the account's call to tool_search goes back to Codex as a tool_search_call that Codex runs, streamed or not", () => {
    const call = chunk({ tool_calls: [{ index: 0, id: 'call_s', type: 'function', function: { name: 'tool_search', arguments: '{"query":"calendar","limit":2}' } }] }, 'tool_calls');
    const searchItem = { id: 'ts_0_call_s', type: 'tool_search_call', status: 'completed', call_id: 'call_s', execution: 'client', arguments: { query: 'calendar', limit: 2 } };
    const streamed = responsesResult(sseEvents(answered([call], { stream: true, tools: [toolSearch] })));
    expect(streamed.items).toEqual([searchItem]);
    expect(streamed.types).toEqual(['response.created', 'response.in_progress', 'response.output_item.added', 'response.output_item.done', 'response.completed']);
    expect(JSON.parse(answered([call], { tools: [toolSearch] })).output).toEqual([searchItem]);
  });
});

describe("responsesError: an error in OpenAI's shape, with the account's own message", () => {
  it('keeps the message and names a type for the status', () => {
    const body = (message: string) => JSON.stringify({ error: { message } });
    expect(JSON.parse(responsesError(429, body('Slow down.')))).toEqual({ error: { message: 'Slow down.', type: 'rate_limit_error', code: null } });
    expect(JSON.parse(responsesError(401, body('x'))).error.type).toBe('authentication_error');
    expect(JSON.parse(responsesError(403, body('x'))).error.type).toBe('permission_error');
    expect(JSON.parse(responsesError(404, body('x'))).error.type).toBe('not_found_error');
    expect(JSON.parse(responsesError(400, body('x'))).error.type).toBe('invalid_request_error');
    expect(JSON.parse(responsesError(502, '<html/>'))).toEqual({ error: { message: 'The account answered 502.', type: 'server_error', code: null } });
  });
});
