import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const task = {
  id: 'shipping-rule-priority-v1',
  filename: 'shipping-rules.json',
  prompt: 'The shipping service picks the first matching rule. In shipping-rules.json, an expedited domestic shipment is charged the ordinary domestic rate. Fix the rule order so expedited domestic shipments cost 1250 cents, ordinary domestic shipments still cost 500 cents, and all international shipments still cost 2300 cents. Preserve the existing rules and change only shipping-rules.json.',
};

const expedited = { region: 'domestic', expedited: true, cents: 1250 };
const domestic = { region: 'domestic', expedited: null, cents: 500 };
const international = { region: 'international', expedited: null, cents: 2300 };
const rules = [domestic, expedited, international];

export const snapshot = JSON.stringify(rules, null, 2) + '\n';
const fixedSnapshot = JSON.stringify([expedited, domestic, international], null, 2) + '\n';

export function gradeTask(folder: string): 'pass' | 'fail' {
  const file = path.join(folder, task.filename);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size > 4096) return 'fail';
  let edited: unknown;
  try {
    edited = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return 'fail';
  }
  if (!Array.isArray(edited) || edited.length !== rules.length ||
      !rules.every((rule) => edited.some((entry) => isDeepStrictEqual(entry, rule)))) return 'fail';
  const price = (region: string, expedited: boolean) => edited.find((rule) =>
    rule.region === region && (rule.expedited === null || rule.expedited === expedited))?.cents;
  return price('domestic', true) === 1250 && price('domestic', false) === 500 &&
    price('international', true) === 2300 && price('international', false) === 2300 ? 'pass' : 'fail';
}

export async function fixtureProvider(_url: URL | RequestInfo, init?: RequestInit): Promise<Response> {
  const body = JSON.parse(String(init?.body));
  const canEdit = body.model === 'fixture-frontier' && body.tools?.some(({ function: tool }: { function: { name: string } }) => tool.name === 'edit')
    && body.messages.at(-1)?.role === 'user';
  const tool = {
    index: 0, id: 'call_shipping_edit', type: 'function',
    function: { name: 'edit', arguments: JSON.stringify({ path: task.filename, oldString: snapshot.trim(), newString: fixedSnapshot.trim() }) },
  };
  const response = { id: 'eval-fixture', object: 'chat.completion.chunk', created: 1, model: body.model };
  const chunks = [
    { ...response, choices: [{ index: 0, delta: { role: 'assistant', ...(canEdit ? { tool_calls: [tool] } : { content: 'Finished.' }) }, finish_reason: null }] },
    { ...response, choices: [{ index: 0, delta: {}, finish_reason: canEdit ? 'tool_calls' : 'stop' }], usage: {
      prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, cost: body.model === 'fixture-frontier' ? 0.000040 : 0.000010,
    } },
  ];
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}
