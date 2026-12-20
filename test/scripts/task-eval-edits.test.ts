import { afterEach, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifierHistory, editHeader, editObserver } from '../../src/agents/opencode-edits.mts';
import { cleanDirs, tmp } from '../helpers/env.ts';

afterEach(cleanDirs);

const edit = { id: 'a', function: { name: 'edit' } };
const read = { id: 'b', function: { name: 'read' } };
const call = { role: 'assistant', tool_calls: [edit, read] };
const result = { role: 'tool', tool_call_id: 'a', content: 'missing' };

it('emits local edit IDs only for primary work on the session that failed', async () => {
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
  const failed = { tool: 'edit', id: 'a', sessionID: 'parent', status: 'error' };
  events.get('execute.after')!(failed);
  expect(request('primary')).toBe('v1,a');
  expect(request('primary', 'child')).toBe('v1');
  for (const kind of ['generate', 'compaction', 'title', 'unknown']) expect(request(kind)).toBeUndefined();
  expect(request('primary')).toBe('v1,a');
  events.get('execute.after')!({ ...failed, status: 'completed' });
  expect(request('primary')).toBe('v1');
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
  for (const header of [null, '', 'v2,a', 'v1,', 'v1,malformed id', 'v1' + ',a'.repeat(17)]) {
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
