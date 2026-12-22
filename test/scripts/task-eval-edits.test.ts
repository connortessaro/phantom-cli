import { afterEach, expect, it } from 'vitest';
import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifierHistory, editHeader, editObserver } from '../../src/agents/opencode-edits.mts';
import { cleanDirs, tmp } from '../helpers/env.ts';

afterEach(cleanDirs);

const edit = { id: 'a', function: { name: 'edit' } };
const read = { id: 'b', function: { name: 'read' } };
const call = { role: 'assistant', tool_calls: [edit, read] };
const result = { role: 'tool', tool_call_id: 'a', content: 'missing' };

async function observer() {
  const source = readFileSync(join(editObserver(tmp(), 'fixture').package, 'index.ts'), 'base64');
  const plugin = (await import('data:text/javascript;base64,' + source)).default;
  const events = new Map<string, (event: object) => void>();
  const hooks = { hook: (name: string, fn: (event: object) => void) => events.set(name, fn) };
  await plugin.setup({ tool: hooks, session: hooks });
  const request = (kind: string, sessionID = 'parent') => {
    const headers: Record<string, string> = {};
    events.get('model.request')!({ sessionID, kind, headers });
    return headers[editHeader];
  };
  const finish = (id: string, failed: boolean, sessionID = 'parent') =>
    events.get('execute.after')!({ tool: 'edit', id, sessionID, status: failed ? 'error' : 'completed' });
  return { finish, request };
}

it('emits local edit IDs only for primary work on the session that failed', async () => {
  const { finish, request } = await observer();
  finish('a', true);
  expect(request('primary')).toBe('v2,a:1:1');
  expect(request('primary', 'child')).toBe('v2');
  for (const kind of ['generate', 'compaction', 'title', 'unknown']) expect(request(kind)).toBeUndefined();
  expect(request('primary')).toBe('v2,a:1:1');
  finish('a', false);
  expect(request('primary')).toBe('v2,a:1:2');
});

it('keeps one failed edit between two successes with the same ID, including after a retry', async () => {
  const { finish, request } = await observer();
  const messages: unknown[] = [];
  const failures = new Set<number>();
  for (const failed of [false, true, false, true]) {
    finish('a', failed);
    messages.push(call, result);
    const header = request('primary');
    const marked = classifierHistory(messages, header, (_, sequence) => failures.add(sequence));
    expect(classifierHistory(messages, request('primary'))).toEqual(marked);
    expect(marked).toEqual(messages.map((m, i) => i % 4 === 3 ? { ...result, is_error: true } : m));
    expect(failures.size).toBe(Math.floor(messages.length / 4));
  }
  finish('a', false);
  const next = [...messages, { role: 'user' }, call, result];
  expect(classifierHistory(next, request('primary'))).toEqual(next);
});

it('round trips the last 16 failed edits across repeated IDs, retries and shortened histories', async () => {
  const { request, finish } = await observer();
  let session = 0;
  fc.assert(fc.property(fc.array(fc.tuple(fc.constantFrom('a', 'b', 'c'), fc.boolean()), { maxLength: 50 }),
    fc.nat(), (edits, start) => {
      const sessionID = String(++session);
      for (const [id, failed] of edits) finish(id, failed, sessionID);
      const visible = edits.slice(start % (edits.length + 1));
      const messages = visible.flatMap(([id]) => [
        { role: 'assistant', tool_calls: [{ ...edit, id }] },
        { role: 'tool', tool_call_id: id },
      ]);
      const expected = visible.flatMap(([, failed], index) => failed ? [index * 2 + 1] : []).slice(-16);
      const header = request('primary', sessionID);
      const marked = classifierHistory(messages, header);
      expect(marked).toEqual(messages.map((m, i) => expected.includes(i) ? { ...m, is_error: true } : m));
      expect(classifierHistory(marked, header)).toEqual(marked);
    }));
});

it('retains at most 16 distinct failures even if all tool calls reuse one ID', async () => {
  const { finish, request } = await observer();
  const messages = Array.from({ length: 17 }, () => {
    finish('a', true);
    return [call, result];
  }).flat();
  const matched: number[] = [];
  const marked = classifierHistory(messages, request('primary'), (_, sequence) => matched.push(sequence));
  expect(marked?.[1]).toEqual(result);
  expect(matched).toEqual(Array.from({ length: 16 }, (_, i) => i + 2));
});

it('marks only matched failed edits in the classifier copy, once and without mutating provider messages', () => {
  const other = { ...result, tool_call_id: 'b' };
  const messages = [call, other, result, result];
  const before = structuredClone(messages);
  const marked = classifierHistory(messages, 'v1,b,a');
  expect(marked).toEqual([call, other, { ...result, is_error: true }, result]);
  expect(classifierHistory(marked, 'v1,b,a')).toEqual(marked);
  expect(messages).toEqual(before);
  expect(classifierHistory(messages, 'v1')).toBe(messages);
  expect(classifierHistory(messages, 'v1,c')).toEqual(before);
  for (const separator of [{ role: 'user' }, { role: 'assistant', tool_calls: [read] }]) {
    const stale = [call, separator, result];
    expect(classifierHistory(stale, 'v1,a')).toEqual(stale);
  }
});

it('detects an absent or invalid edit observer instead of silently running the control', () => {
  for (const header of [null, '', 'v2,a', 'v2,a:1:0', 'v2,a:0:1', 'v2' + ',a:1:1'.repeat(17), 'v1,', 'v1,malformed id', 'v1' + ',a'.repeat(17)]) {
    expect(classifierHistory([call, result], header)).toBeNull();
  }
  expect(classifierHistory(null, 'v1')).toBeNull();
});

it('keeps old task errors out of a follow-up even when OpenCode retains both edits', () => {
  const nextCall = { role: 'assistant', tool_calls: [{ ...edit, id: 'new' }] };
  const latest = { ...result, tool_call_id: 'new' };
  const past = [call, result, { role: 'user', content: 'Next task' }];
  expect(classifierHistory(past, 'v1,a')).toEqual(past);
  const matched = new Set();
  const current = classifierHistory([...past, nextCall, latest], 'v1,a,new', id => matched.add(id));
  expect(current).toEqual([...past, nextCall, { ...latest, is_error: true }]);
  expect([...matched]).toEqual(['new']);
});
