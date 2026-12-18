export type SseEvent = { event: string | null; data: Record<string, unknown> };

export function sseEvents(text: string): SseEvent[] {
  return text
    .split('\n\n')
    .filter((block) => block.trim())
    .map((block) => {
      const lines = block.split('\n');
      const event = lines.find((line) => line.startsWith('event: '))?.slice(7) ?? null;
      const data = lines.filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n');
      return { event, data: JSON.parse(data) };
    });
}

type Block = { type: string; text?: string; id?: string; name?: string; input?: unknown; json?: string };

export function anthropicMessage(events: SseEvent[]): Record<string, unknown> & { content: Block[]; types: unknown[] } {
  let message: Record<string, unknown> = {};
  const blocks: Block[] = [];
  let error: unknown;
  for (const { event, data } of events) {
    if (event !== data.type) throw new Error(`event line ${event} does not match data type ${String(data.type)}`);
    if (data.type === 'message_start') message = { ...(data.message as object) };
    if (data.type === 'content_block_start') {
      const block = data.content_block as Block;
      blocks[data.index as number] = block.type === 'tool_use' ? { ...block, json: '' } : { ...block };
    }
    if (data.type === 'content_block_delta') {
      const block = blocks[data.index as number];
      const delta = data.delta as { type: string; text?: string; partial_json?: string };
      if (delta.type === 'text_delta') block.text += delta.text ?? '';
      if (delta.type === 'input_json_delta') block.json += delta.partial_json ?? '';
    }
    if (data.type === 'content_block_stop') {
      const block = blocks[data.index as number];
      if (block.type === 'tool_use') block.input = block.json ? JSON.parse(block.json) : {};
      delete block.json;
    }
    if (data.type === 'message_delta') message = { ...message, ...(data.delta as object), usage: { ...(message.usage as object), ...(data.usage as object) } };
    if (data.type === 'error') error = data.error;
  }
  return { ...message, content: blocks, ...(error !== undefined && { error }), types: events.map((e) => e.data.type) };
}

export function responsesResult(events: SseEvent[]) {
  const done: Record<string, unknown>[] = [];
  let text = '';
  let arguments_ = '';
  let final: Record<string, unknown> | undefined;
  events.forEach(({ event, data }, position) => {
    if (event !== data.type) throw new Error(`event line ${event} does not match data type ${String(data.type)}`);
    if (data.sequence_number !== position) throw new Error(`event ${position} has sequence_number ${String(data.sequence_number)}`);
    if (data.type === 'response.output_text.delta') text += data.delta as string;
    if (data.type === 'response.function_call_arguments.delta') arguments_ += data.delta as string;
    if (data.type === 'response.output_item.done') done.push(data.item as Record<string, unknown>);
    if (data.type === 'response.completed' || data.type === 'response.incomplete' || data.type === 'response.failed') final = data.response as Record<string, unknown>;
  });
  return { text, arguments: arguments_, items: done, response: final, types: events.map((e) => e.data.type) };
}
