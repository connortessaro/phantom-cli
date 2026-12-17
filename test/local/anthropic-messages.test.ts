import { describe, it, expect } from 'vitest';
import { ANTHROPIC_MESSAGES, anthropicError, messagesToChat } from '../../src/local/anthropic-messages.mts';
import type { ChatChunk } from '../../src/local/chatgpt-plan.mts';
import { anthropicMessage, sseEvents } from '../helpers/agent-answers.ts';

const bash = { name: 'Bash', description: 'Runs a shell command.', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } };
const PNG = 'iVBORw0KGgo=';

const chunk = (delta: ChatChunk['choices'][number]['delta'], finish: ChatChunk['choices'][number]['finish_reason'] = null): ChatChunk => ({
  id: 'chatcmpl-abc',
  object: 'chat.completion.chunk',
  created: 1_800_000_000,
  model: 'glm-5.4',
  choices: [{ index: 0, delta, finish_reason: finish }],
});

const usage = (prompt: number, completion: number, cached?: number): ChatChunk => ({
  ...chunk({}),
  choices: [],
  usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, ...(cached !== undefined && { prompt_tokens_details: { cached_tokens: cached } }) },
});

function streamed(chunks: ChatChunk[], stream = true): string {
  const { writer } = ANTHROPIC_MESSAGES.request({ stream, messages: [] });
  return chunks.map((c) => writer.write(c)).join('') + writer.end();
}

describe('messagesToChat: a Claude Code request to the Chat Completions body phantom routes', () => {
  it('a turn with a tool result: all system text first as one message, tool calls on the assistant message, each result a tool message, and the rest of that user message after them', () => {
    const chat = messagesToChat({
      model: 'claude-code/phantom',
      max_tokens: 32000,
      stream: true,
      thinking: { type: 'adaptive', display: 'omitted' },
      output_config: { effort: 'high' },
      metadata: { user_id: 'someone' },
      context_management: { edits: [] },
      system: [{ type: 'text', text: 'You are Claude Code.' }, { type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
      tools: [bash],
      messages: [
        { role: 'user', content: [{ type: 'text', text: '<system-reminder>ok</system-reminder>' }, { type: 'text', text: 'List the files.' }] },
        { role: 'system', content: [{ type: 'text', text: 'The Read tool is back.' }] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm', signature: 's' }, { type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt\nb.txt' }, { type: 'text', text: 'Thanks.' }] },
      ],
    });
    expect(chat).toEqual({
      model: 'claude-code/phantom',
      messages: [
        { role: 'system', content: 'You are Claude Code.\n\nBe brief.\n\nThe Read tool is back.' },
        { role: 'user', content: '<system-reminder>ok</system-reminder>\n\nList the files.' },
        { role: 'assistant', content: 'Looking.', tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] },
        { role: 'tool', tool_call_id: 'toolu_1', content: 'a.txt\nb.txt' },
        { role: 'user', content: 'Thanks.' },
      ],
      stream: true,
      stream_options: { include_usage: true },
      tools: [{ type: 'function', function: { name: 'Bash', description: 'Runs a shell command.', parameters: bash.input_schema } }],
      max_completion_tokens: 32000,
      reasoning_effort: 'high',
    });
  });

  it('an assistant turn of only tool calls has no text, and several results follow it in order', () => {
    const chat = messagesToChat({
      messages: [
        { role: 'user', content: 'Read both.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a' } }, { type: 'tool_use', id: 't2', name: 'Read', input: { path: 'b' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'one' }] }, { type: 'tool_result', tool_use_id: 't2', is_error: true, content: [{ type: 'text', text: '<tool_use_error>missing</tool_use_error>' }] }] },
      ],
    });
    expect(chat.messages).toEqual([
      { role: 'user', content: 'Read both.' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 't1', type: 'function', function: { name: 'Read', arguments: '{"path":"a"}' } },
        { id: 't2', type: 'function', function: { name: 'Read', arguments: '{"path":"b"}' } },
      ] },
      { role: 'tool', tool_call_id: 't1', content: 'one' },
      { role: 'tool', tool_call_id: 't2', content: '<tool_use_error>missing</tool_use_error>' },
    ]);
  });

  it('images and PDFs, typed or read by a tool, reach the model as image and file parts', () => {
    const chat = messagesToChat({
      messages: [
        { role: 'user', content: [
          { type: 'text', text: 'What is this?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
          { type: 'image', source: { type: 'url', url: 'https://example.com/cat.png' } },
          { type: 'document', title: 'spec.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBER' } },
          { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'plain notes' } },
          { type: 'search_result', source: 'x', content: [] },
        ] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { path: 'shot.png' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Read shot.png' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] }] },
      ],
    });
    expect(chat.messages).toEqual([
      { role: 'user', content: [
        { type: 'text', text: 'What is this?' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } },
        { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
        { type: 'file', file: { filename: 'spec.pdf', file_data: 'data:application/pdf;base64,JVBER' } },
        { type: 'text', text: 'plain notes' },
      ] },
      { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'Read', arguments: '{"path":"shot.png"}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'Read shot.png' },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } }] },
    ]);
  });

  it('a deferred tool joins the tools once a ToolSearch result names it, as Claude Code 2.1.348 sends it with tool search on', () => {
    const fakeTool = { name: 'mcp__fake__tool_7', description: 'Fake tool 7.', input_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] }, defer_loading: true };
    const placeholder = { name: 'DeferredToolPlaceholder', description: 'Never call this tool.', input_schema: { type: 'object', properties: {} }, defer_loading: true };
    const toolSearch = { name: 'ToolSearch', description: 'Fetches deferred tools.', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } };
    const beforeSearch = messagesToChat({ messages: [{ role: 'user', content: 'reply ok' }], tools: [toolSearch, placeholder] });
    expect(beforeSearch.tools).toEqual([{ type: 'function', function: { name: 'ToolSearch', description: 'Fetches deferred tools.', parameters: toolSearch.input_schema } }]);

    const afterSearch = messagesToChat({
      messages: [
        { role: 'user', content: 'reply ok' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_01', name: 'ToolSearch', input: { query: 'select:mcp__fake__tool_7' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: [{ type: 'tool_reference', tool_name: 'mcp__fake__tool_7' }] }] },
      ],
      tools: [toolSearch, placeholder, fakeTool],
    });
    expect(afterSearch.tools).toEqual([
      { type: 'function', function: { name: 'ToolSearch', description: 'Fetches deferred tools.', parameters: toolSearch.input_schema } },
      { type: 'function', function: { name: 'mcp__fake__tool_7', description: 'Fake tool 7.', parameters: fakeTool.input_schema } },
    ]);
    expect(afterSearch.messages).toContainEqual({ role: 'tool', tool_call_id: 'toolu_01', content: 'mcp__fake__tool_7' });
  });

  it('offers only the tools a Chat Completions account can run: no server tools and no deferred tools nothing has loaded', () => {
    const chat = messagesToChat({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        bash,
        { name: 'Later', description: 'Loaded on demand.', input_schema: { type: 'object' }, defer_loading: true },
        { type: 'web_search_20250305', name: 'web_search', max_uses: 3 },
        { type: 'custom', name: 'Notes', input_schema: { type: 'object', properties: {} } },
        { name: 'Bare' },
      ],
    });
    expect(chat.tools).toEqual([
      { type: 'function', function: { name: 'Bash', description: 'Runs a shell command.', parameters: bash.input_schema } },
      { type: 'function', function: { name: 'Notes', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'Bare', parameters: { type: 'object', properties: {} } } },
    ]);
  });

  it('tool_choice, parallel calls, sampling, stop sequences and effort carry over; with no tools, no tool_choice', () => {
    const base = { messages: [{ role: 'user', content: 'hi' }], tools: [bash] };
    expect(messagesToChat({ ...base, tool_choice: { type: 'any', disable_parallel_tool_use: true } })).toMatchObject({ tool_choice: 'required', parallel_tool_calls: false });
    expect(messagesToChat({ ...base, tool_choice: { type: 'auto' } }).tool_choice).toBe('auto');
    expect(messagesToChat({ ...base, tool_choice: { type: 'none' } }).tool_choice).toBe('none');
    expect(messagesToChat({ ...base, tool_choice: { type: 'tool', name: 'Bash' } }).tool_choice).toEqual({ type: 'function', function: { name: 'Bash' } });
    expect(messagesToChat({ ...base, tool_choice: { type: 'tool' } })).not.toHaveProperty('tool_choice');
    expect(messagesToChat({ ...base, tool_choice: { type: 'mystery' } })).not.toHaveProperty('tool_choice');
    expect(messagesToChat({ messages: base.messages, tool_choice: { type: 'any' } })).not.toHaveProperty('tool_choice');
    expect(messagesToChat({ ...base, temperature: 0.2, top_p: 0.9, stop_sequences: ['END', 7] })).toMatchObject({ temperature: 0.2, top_p: 0.9, stop: ['END'] });
    expect(messagesToChat({ ...base, output_config: { effort: 'max' } }).reasoning_effort).toBe('high');
    expect(messagesToChat({ ...base, output_config: { effort: 'low' } }).reasoning_effort).toBe('low');
    expect(messagesToChat({ ...base, output_config: { effort: 'high' }, thinking: { type: 'disabled' } })).not.toHaveProperty('reasoning_effort');
    expect(messagesToChat({ ...base, output_config: { effort: 'turbo' } })).not.toHaveProperty('reasoning_effort');
  });

  it('a string system prompt and string turns pass through; unknown roles and blocks are left out', () => {
    expect(messagesToChat({ system: 'Short.', messages: [{ role: 'user', content: 'hi' }, { role: 'tool', content: 'x' }, 'junk', { role: 'assistant', content: 'hello' }] }).messages).toEqual([
      { role: 'system', content: 'Short.' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ]);
  });
});

describe('the answer back to Claude Code', () => {
  it('streamed: text streams as it arrives, then each tool call whole, then why it stopped and the usage', () => {
    const text = streamed([
      chunk({ role: 'assistant', content: 'Let me ' }),
      chunk({ content: 'look.' }),
      chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"comm' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: 'and":"ls"}' } }] }),
      chunk({ tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'Read', arguments: '' } }] }),
      chunk({}, 'tool_calls'),
      usage(1200, 40, 1000),
    ]);
    const message = anthropicMessage(sseEvents(text));
    expect(message).toMatchObject({
      id: 'msg_abc',
      type: 'message',
      role: 'assistant',
      model: 'glm-5.4',
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 200, output_tokens: 40, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 },
      content: [
        { type: 'text', text: 'Let me look.' },
        { type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls' } },
        { type: 'tool_use', id: 'call_2', name: 'Read', input: {} },
      ],
    });
    expect(message.types).toEqual([
      'message_start',
      'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_stop',
      'message_delta', 'message_stop',
    ]);
  });

  it('why it stopped: a full answer ends the turn, a cut one hit max_tokens, a filtered one is a refusal', () => {
    expect(anthropicMessage(sseEvents(streamed([chunk({ content: 'Done.' }, 'stop')]))).stop_reason).toBe('end_turn');
    expect(anthropicMessage(sseEvents(streamed([chunk({ content: 'Partial' }, 'length')]))).stop_reason).toBe('max_tokens');
    expect(anthropicMessage(sseEvents(streamed([chunk({ refusal: 'No.' }, 'content_filter')])))).toMatchObject({ stop_reason: 'refusal', content: [{ type: 'text', text: 'No.' }] });
  });

  it('an account that sent nothing still gets a well-formed empty message', () => {
    expect(anthropicMessage(sseEvents(streamed([])))).toMatchObject({ id: 'msg_phantom-local', content: [], stop_reason: 'end_turn', usage: { input_tokens: 0, output_tokens: 0 } });
  });

  it('a tool call whose arguments are not a JSON object reaches Claude Code with empty input instead of breaking the stream', () => {
    const text = streamed([chunk({ tool_calls: [{ index: 0, id: 'c', type: 'function', function: { name: 'Bash', arguments: '{"command": "l' } }] }, 'tool_calls')]);
    expect(anthropicMessage(sseEvents(text)).content).toEqual([{ type: 'tool_use', id: 'c', name: 'Bash', input: {} }]);
  });

  it('a stream that breaks ends with an error event Claude Code shows', () => {
    const { writer } = ANTHROPIC_MESSAGES.request({ stream: true, messages: [] });
    if (!writer.stream) throw new Error('expected a streaming writer');
    const text = writer.write(chunk({ content: 'Hal' })) + writer.fail('Account "zai" stopped before it finished the answer.');
    const message = anthropicMessage(sseEvents(text));
    expect(message.error).toEqual({ type: 'api_error', message: 'Account "zai" stopped before it finished the answer.' });
    expect(message.types).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'error']);
    const { writer: early } = ANTHROPIC_MESSAGES.request({ stream: true, messages: [] });
    if (!early.stream) throw new Error('expected a streaming writer');
    expect(sseEvents(early.fail('gone')).map((e) => e.data.type)).toEqual(['message_start', 'error']);
  });

  it('not streamed: one message with the text, the tool calls and the usage', () => {
    const body = JSON.parse(streamed([chunk({ content: 'Running it.' }), chunk({ tool_calls: [{ index: 0, id: 'call_9', type: 'function', function: { name: 'Bash', arguments: '{"command":"pwd"}' } }] }, 'tool_calls'), usage(30, 5)], false));
    expect(body).toEqual({
      id: 'msg_abc',
      type: 'message',
      role: 'assistant',
      model: 'glm-5.4',
      content: [{ type: 'text', text: 'Running it.' }, { type: 'tool_use', id: 'call_9', name: 'Bash', input: { command: 'pwd' } }],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 30, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
    expect(JSON.parse(streamed([chunk({ content: 'Hi.' }, 'stop')], false)).content).toEqual([{ type: 'text', text: 'Hi.' }]);
  });
});

describe("anthropicError: an error in Anthropic's shape, with the account's own message", () => {
  it('names the error type for the status and keeps the message', () => {
    const body = (message: string) => JSON.stringify({ error: { message, type: 'whatever' } });
    expect(JSON.parse(anthropicError(429, body('Slow down.')))).toEqual({ type: 'error', error: { type: 'rate_limit_error', message: 'Slow down.' } });
    expect(JSON.parse(anthropicError(401, body('Bad key.'))).error.type).toBe('authentication_error');
    expect(JSON.parse(anthropicError(403, body('No.'))).error.type).toBe('permission_error');
    expect(JSON.parse(anthropicError(400, body('Bad.'))).error.type).toBe('invalid_request_error');
    expect(JSON.parse(anthropicError(413, body('Big.'))).error.type).toBe('request_too_large');
    expect(JSON.parse(anthropicError(502, body('Gone.'))).error.type).toBe('api_error');
    expect(JSON.parse(anthropicError(529, body('Busy.'))).error.type).toBe('overloaded_error');
    expect(JSON.parse(anthropicError(418, body('Teapot.'))).error.type).toBe('invalid_request_error');
  });

  it('an error page that is not JSON still gets a message with the status', () => {
    expect(JSON.parse(anthropicError(503, '<html>down</html>'))).toEqual({ type: 'error', error: { type: 'api_error', message: 'The account answered 503.' } });
  });
});
