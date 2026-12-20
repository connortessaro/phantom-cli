import { expect, it } from 'vitest';
import { classifierHistory } from '../../src/agents/opencode-edits.mts';

const edit = { id: 'a', function: { name: 'edit' } };
const read = { id: 'b', function: { name: 'read' } };
const call = { role: 'assistant', tool_calls: [edit, read] };
const result = { role: 'tool', tool_call_id: 'a', content: 'missing' };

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
