import { stripVTControlCharacters } from 'node:util';
import { isObject, list, toolInput } from '../local/chat-answer.mts';

type State = 'failing' | 'passed' | 'improving' | 'regressing' | 'changed' | 'unchanged' | 'rechecked';
export type TypeCheck = { state: State; errors: number; previousErrors?: number };
type Observation = { indices: number[]; key: string; errors: string[] };

function diagnostics(content: string) {
  const errors: string[] = [];
  for (const line of stripVTControlCharacters(content).split(/\r?\n/)) {
    const match = /^(.+?\.[cm]?[jt]sx?)(?:\(\d+,\d+\):|:\d+:\d+\s+-)\s*error (TS\d{4,5}:.+)$/i.exec(line.trim());
    if (match) errors.push(match[1] + ' ' + match[2]);
  }
  return errors.sort();
}

function compare(previous: string[] | undefined, errors: string[], edited: boolean): State {
  if (!errors.length) return 'passed';
  if (!previous?.length) return 'failing';
  if (!edited) return 'rechecked';
  if (errors.length < previous.length) return 'improving';
  if (errors.length > previous.length) return 'regressing';
  return errors.every((error, i) => error === previous[i]) ? 'unchanged' : 'changed';
}

export function typeCheckHistory(input: unknown[], exit?: { id: string; code: number }) {
  const messages = input.slice();
  let previous: Observation | undefined;
  let edited = false;
  let typeCheck: TypeCheck | undefined;
  const start = input.findLastIndex(m => isObject(m) && m.role === 'user') + 1;
  for (let index = start + 1; index < input.length; index++) {
    const result = input[index];
    const assistant = input[index - 1];
    if (!isObject(result) || result.role !== 'tool' || !isObject(assistant) || assistant.role !== 'assistant') continue;
    const calls = list(assistant.tool_calls);
    const call = calls[0];
    if (calls.length !== 1 || !isObject(call) || typeof call.id !== 'string' || call.id !== result.tool_call_id ||
        !isObject(call.function) || typeof call.function.name !== 'string' || typeof result.content !== 'string') continue;
    const { name, arguments: args } = call.function;
    if (['edit','write','apply_patch'].includes(name)) {
      if (result.is_error !== true && /^(?:Edited |Wrote |Successfully |Applied |File updated)/i.test(result.content)) edited = true;
      continue;
    }
    if (!['shell','bash','Bash','exec_command','shell_command'].includes(name) || typeof args !== 'string') continue;
    const data = toolInput(args);
    const command = data.command ?? data.cmd;
    if (typeof command !== 'string' || !/^(?:(?:pnpm|bun|npm|yarn|npx) (?:(?:run|exec) )?)?(?:tsc|typecheck)(?: [\w./:=@-]+)*$/.test(command)) continue;
    const key = JSON.stringify([command, data.workdir ?? data.cwd ?? null]);
    const errors = diagnostics(result.content);
    const latest = index === input.length - 1;
    const successful = latest && name === 'shell' && exit?.id === call.id
      ? exit.code === 0 : /(?:^|\n)(?:\(no output, exit code 0\)|Exit code: 0|Process exited with code 0)\s*$/i.test(result.content);
    if (!errors.length && (!successful || result.is_error === true)) {
      previous = undefined;
      edited = false;
      continue;
    }
    const prior = previous?.key === key ? previous : undefined;
    const state = compare(prior?.errors, errors, edited);
    if (prior?.errors.length && state !== 'unchanged') {
      for (const position of prior.indices) {
        messages[position] = { ...input[position] as object, content: 'Earlier TypeScript check superseded.', is_error: false };
      }
    }
    if (errors.length) messages[index] = { ...result, is_error: true, content: stripVTControlCharacters(result.content) };
    if (latest) typeCheck = { state, errors: errors.length, ...(prior && { previousErrors: prior.errors.length }) };
    const indices = state === 'unchanged' && prior ? prior.indices : [];
    indices.push(index);
    previous = { key, indices, errors };
    edited = false;
  }
  return { messages, typeCheck };
}
