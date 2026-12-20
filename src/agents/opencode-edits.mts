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
      const failures = new Map();
      await tool.hook("execute.after", event => {
        if (!event.sessionID || event.tool !== 'edit' || event.codemode || typeof event.id !== 'string'
          || !/^[a-zA-Z0-9_-]{1,128}$/.test(event.id)) return;
        const ids = failures.get(event.sessionID) ?? new Set();
        ids.delete(event.id);
        if (event.status === 'error') ids.add(event.id);
        if (ids.size > 16) ids.delete(ids.values().next().value);
        if (!failures.has(event.sessionID) && failures.size >= 128) failures.delete(failures.keys().next().value);
        failures.set(event.sessionID, ids);
      });
      await session.hook("model.request", event => {
        if (event.kind !== "primary") return;
        event.headers["${editHeader}"] = ["v1", ...(failures.get(event.sessionID) ?? [])].join(",");
      }, { providerID: ${JSON.stringify(provider)} });
    }
  };`, { mode: 0o600 });
  return { package: folder };
}

export function classifierHistory(messages: unknown, header: string | null, matched?: (id: string) => void): unknown[] | null {
  if (!Array.isArray(messages) || !header || !/^v1(?:,[a-zA-Z0-9_-]{1,128}){0,16}$/.test(header)) return null;
  const failed = new Set(header.split(',').slice(1));
  if (!failed.size) return messages;
  const pending = new Set<string>();
  const latestUser = messages.findLastIndex(message => isObject(message) && message.role === 'user');
  return messages.map((message: unknown, index) => {
    if (index <= latestUser) return message;
    if (!isObject(message)) return message;
    if (message.role === 'assistant') {
      pending.clear();
      for (const call of list(message.tool_calls)) {
        if (isObject(call) && typeof call.id === 'string' && failed.has(call.id) &&
            isObject(call.function) && call.function.name === 'edit') pending.add(call.id);
      }
    } else if (message.role === 'tool') {
      if (typeof message.tool_call_id === 'string' && pending.delete(message.tool_call_id)) {
        matched?.(message.tool_call_id);
        return { ...message, is_error: true };
      }
    } else pending.clear();
    return message;
  });
}
