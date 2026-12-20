import { expect, it } from 'vitest';
import { typeCheckHistory } from '../../src/agents/type-checks.mts';
import { isObject } from '../../src/local/chat-answer.mts';

const diagnostic = "quote.ts(3,28): error TS2322: Type 'string' is not assignable to type 'number'.";
const other = 'fees.ts(1,61): error TS2304: Cannot find name fee.';
function tool(id: string, name: string, content: string, args = {}, error = false) {
  return [{role:'assistant',tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]},
    {role:'tool',tool_call_id:id,content,...(error && {is_error:true})}];
}
const check = (content: string, command = 'tsc --noEmit', id = 's') => tool(id,'shell',content,{command});
const edited = tool('edit1','edit','Edited rates.ts (1 replacement)');

it('recognizes TypeScript diagnostics without a tool error and keeps provider history intact', () => {
  const input = check(diagnostic);
  const before = structuredClone(input);
  const a = typeCheckHistory(input);
  expect(a.messages.at(-1)).toMatchObject({is_error:true});
  expect(a.typeCheck).toEqual({state:'failing', errors:1});
  expect(typeCheckHistory(input)).toEqual(a);
  expect(input).toEqual(before);
  expect(typeCheckHistory(tool('s','shell',diagnostic,{command:'tsc --noEmit'},true))).toEqual(a);
  expect(typeCheckHistory(check('app.ts:3:5 - error TS2304: Missing symbol.')).typeCheck?.errors).toBe(1);
});

it('distinguishes shrinking, changed, growing, repeated and resolved diagnostics after edits', () => {
  const both = diagnostic + '\n' + other;
  const after = (first: string, last: string) => typeCheckHistory([...check(first),...edited,...check(last)]);
  const less = after(both,diagnostic);
  expect(less.typeCheck).toEqual({state:'improving',previousErrors:2,errors:1});
  expect(less.messages.filter(v => isObject(v) && v.is_error)).toHaveLength(1);
  expect(after(diagnostic,other).typeCheck?.state).toBe('changed');
  expect(after(diagnostic,both).typeCheck?.state).toBe('regressing');
  const same = after(both,other + '\n' + diagnostic.replace('3,28','4,7'));
  expect(same.typeCheck?.state).toBe('unchanged');
  expect(same.messages.filter(v => isObject(v) && v.is_error)).toHaveLength(2);
  const resolved = typeCheckHistory([...check(both), ...edited, ...check(both), ...edited, ...check('(no output, exit code 0)')]);
  expect(resolved.messages.filter(v => isObject(v) && v.is_error)).toHaveLength(0);
  expect(after(both,'(no output, exit code 0)').typeCheck).toEqual({state:'passed',previousErrors:2,errors:0});
  expect(typeCheckHistory(check(''),{id:'s',code:0}).typeCheck?.state).toBe('passed');
  expect(typeCheckHistory(check(''),{id:'other',code:0}).typeCheck).toBeUndefined();
});

it('does not count reruns, failed edits, other scopes, unrelated tools or quoted diagnostics as progress', () => {
  const first = check(diagnostic);
  for (const between of [[],tool('x','read',diagnostic),tool('x','edit','failed',{},true)]) {
    const pair = typeCheckHistory([...first,...between,...first]);
    expect(pair.typeCheck?.state).toBe('rechecked');
    expect(pair.messages.filter(v => isObject(v) && v.is_error && v.tool_call_id === 's')).toHaveLength(1);
    expect(pair.messages.slice(first.length, first.length + between.length)).toEqual(between);
  }
  expect(typeCheckHistory([...first,{role:'user',content:'next'},...first]).typeCheck?.state).toBe('failing');
  expect(typeCheckHistory([...first,...edited,...check(other,'pnpm typecheck')]).typeCheck?.state).toBe('failing');
  for (const messages of [tool('x','read',diagnostic),check(diagnostic,'echo tsc'),check(diagnostic,'tsc; cat x'),
    check('error example TS1234'),[first[0],{...first[1],tool_call_id:'other'}],
    [...first,...edited],check('tsc: command not found\nExit code: 127'),[]]) {
    expect(typeCheckHistory(messages).typeCheck).toBeUndefined();
  }
});
