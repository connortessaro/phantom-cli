import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isObject, list } from '../local/chat-answer.mts';

export const editHeader = 'x-phantom-opencode-edit-errors';

export function editObserver(root: string, provider: string) {
  const folder = path.join(root, 'phantom-edit-observer');
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(path.join(folder, 'index.ts'), `export default {
    id: "phantom-edit-observer",
    async setup({ session, tool }) {
      const sessions = new Map();
      await tool.hook("execute.after", event => {
        if (!event.sessionID || event.tool !== 'edit' || event.codemode || typeof event.id !== 'string'
          || !/^[a-zA-Z0-9_-]{1,128}$/.test(event.id)) return;
        const state = sessions.get(event.sessionID) ?? { sequence: 0, failures: [] };
        for (const failure of state.failures) {
          if (failure.id === event.id) failure.fromEnd++;
        }
        if (event.status === 'error') {
          state.failures.push({ id: event.id, sequence: ++state.sequence, fromEnd: 1 });
          if (state.failures.length > 16) state.failures.shift();
        }
        if (!sessions.has(event.sessionID) && sessions.size >= 128) sessions.delete(sessions.keys().next().value);
        sessions.set(event.sessionID, state);
      });
      await session.hook("model.request", event => {
        if (event.kind !== "primary") return;
        const failures = sessions.get(event.sessionID)?.failures ?? [];
        event.headers["${editHeader}"] = ["v2", ...failures.map(f => [f.id, f.sequence, f.fromEnd].join(":"))].join(",");
      }, { providerID: ${JSON.stringify(provider)} });
    }
  };`, { mode: 0o600 });
  return { package: folder };
}

export function classifierHistory(messages: unknown, header: string | null, matched?: (id: string, sequence: number) => void): unknown[] | null {
  if (!Array.isArray(messages) || !header) return null;
  if (!/^v1(?:,[a-zA-Z0-9_-]{1,128}){0,16}$/.test(header) &&
      !/^v2(?:,[a-zA-Z0-9_-]{1,128}:[1-9][0-9]{0,8}:[1-9][0-9]{0,8}){0,16}$/.test(header)) return null;
  const failures = header.split(',').slice(1).map(entry => {
    const [id, sequence = '0', fromEnd = '1'] = entry.split(':');
    return { id, sequence: Number(sequence), fromEnd: Number(fromEnd) };
  });
  if (!failures.length) return messages;
  const results = new Map<string, number[]>();
  for (const { id } of failures) results.set(id, []);
  const pending = new Set<string>();
  const latestUser = messages.findLastIndex(message => isObject(message) && message.role === 'user');
  for (let index = latestUser + 1; index < messages.length; index++) {
    const message: unknown = messages[index];
    if (!isObject(message)) continue;
    if (message.role === 'assistant') {
      pending.clear();
      for (const call of list(message.tool_calls)) {
        if (isObject(call) && typeof call.id === 'string' && results.has(call.id) &&
            isObject(call.function) && call.function.name === 'edit') pending.add(call.id);
      }
    } else if (message.role === 'tool') {
      if (typeof message.tool_call_id === 'string' && pending.delete(message.tool_call_id)) {
        results.get(message.tool_call_id)!.push(index);
      }
    } else pending.clear();
  }
  const byResult = new Map<number, typeof failures[number]>();
  for (const failure of failures) {
    const index = results.get(failure.id)!.at(-failure.fromEnd);
    if (index !== undefined) byResult.set(index, failure);
  }
  return messages.map((message: unknown, index) => {
    const failure = byResult.get(index);
    if (!failure || !isObject(message)) return message;
    matched?.(failure.id, failure.sequence);
    return { ...message, is_error: true };
  });
}
