import { describe, it, expect } from 'vitest';
import { AnswerSoFar, readChatAnswer } from '../../src/local/chat-answer.mts';
import type { ChatChunk } from '../../src/local/chatgpt-plan.mts';

const sse = (text: string, init: { status?: number } = {}) => new Response(text, { status: init.status ?? 200, headers: { 'content-type': 'text/event-stream' } });

async function read(answer: Response) {
  const chunks: ChatChunk[] = [];
  const result = await readChatAnswer(answer, (chunk) => chunks.push(chunk));
  const so = new AnswerSoFar();
  for (const chunk of chunks) so.take(chunk);
  return { ...result, chunks, answer: so };
}

describe("readChatAnswer: an account's Chat Completions answer as Chat chunks", () => {
  it('a stream with CRLF lines, comments, an unreadable line and usage details adds up to the text, calls, finish and usage', async () => {
    const body = [
      ': keep-alive',
      'event: message',
      'data: {"id":"chatcmpl-1","created":5,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi "}}]}',
      '',
      'data:{"choices":[{"index":0,"delta":{"content":"there","tool_calls":[{"index":1,"id":"b","function":{"name":"second","arguments":"{}"}}]}},{"index":1,"delta":{"content":"other choice"}}]}',
      '',
      'data: not json',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"a","function":{"name":"first"}}]},"finish_reason":"eos"}]}',
      '',
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":6},"completion_tokens_details":{"reasoning_tokens":2}}}',
      '',
      'data: [DONE]',
      '',
    ].join('\r\n');
    const { done, tokens, chunks, answer } = await read(sse(body));
    expect(done).toBe(true);
    expect(tokens).toEqual({ in: 10, out: 4 });
    expect(chunks[0]).toMatchObject({ id: 'chatcmpl-1', created: 5, model: 'm' });
    expect(answer.text).toBe('Hi there');
    expect(answer.calls).toEqual([{ id: 'a', name: 'first', arguments: '' }, { id: 'b', name: 'second', arguments: '{}' }]);
    expect(answer.finish).toBe('stop');
    expect(answer.usage).toEqual({ prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_tokens_details: { cached_tokens: 6 }, completion_tokens_details: { reasoning_tokens: 2 } });
  });

  it('a stream that ends without [DONE] is whole; one that breaks before [DONE] is not', async () => {
    expect((await read(sse('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'))).done).toBe(true);
    let pulls = 0;
    const breaking = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hal"}}]}\n\n'));
        else controller.error(new Error('socket hang up'));
      },
    });
    const broken = await read(new Response(breaking, { headers: { 'content-type': 'text/event-stream' } }));
    expect(broken.done).toBe(false);
    expect(broken.answer.text).toBe('Hal');
  });

  it('a whole completion is one chunk; an answer that is not JSON is not done', async () => {
    const whole = await read(new Response(JSON.stringify({ choices: [{ message: { content: 'Whole.', tool_calls: [{ id: 'c', function: { name: 'f', arguments: '{"a":1}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }), { headers: { 'content-type': 'application/json' } }));
    expect(whole).toMatchObject({ done: true, tokens: { in: 3, out: 1 } });
    expect(whole.answer.text).toBe('Whole.');
    expect(whole.answer.calls).toEqual([{ id: 'c', name: 'f', arguments: '{"a":1}' }]);
    expect(whole.answer.finish).toBe('tool_calls');
    expect(whole.chunks[0]).toMatchObject({ id: 'phantom-local', model: '' });
    expect((await read(new Response('<html>oops</html>'))).done).toBe(false);
    expect((await read(new Response('{"no":"choices"}', { headers: { 'content-type': 'application/json' } }))).chunks).toEqual([]);
  });
});
