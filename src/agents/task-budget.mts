import { findModel, type Catalog } from '../catalog/catalog.mts';
import { isObject } from '../local/chat-answer.mts';
import type { RequestRecord } from '../local/request-log.mts';

const models = [
  { name: 'gpt-5.4-mini', snapshot: 'gpt-5.4-mini-2026-03-17', context: 400000, inputNanoUsd: 750, outputNanoUsd: 4500 },
  { name: 'gpt-5.4', snapshot: 'gpt-5.4-2026-03-05', context: 1050000, inputNanoUsd: 2500, outputNanoUsd: 15000 },
] as const;
type Model = typeof models[number];

const allowed = new Set([
  'model', 'messages', 'tools', 'tool_choice', 'parallel_tool_calls', 'stream', 'stream_options', 'n',
  'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'reasoning_effort', 'response_format',
  'service_tier', 'store', 'stop', 'seed', 'frequency_penalty', 'presence_penalty', 'verbosity',
]);

export function readMicroUsd(amount: string) {
  if (!/^(0|[1-9]\d{0,5})(?:\.\d{1,6})?$/.test(amount)) return null;
  const [whole, fraction = ''] = amount.split('.');
  return Number(whole) * 1_000_000 + Number(fraction.padEnd(6, '0')) || null;
}

function cost(rate: Model, input: number, output: number) {
  const long = rate.name === 'gpt-5.4' && input > 272000;
  const nanoUsd = input * rate.inputNanoUsd * (long ? 2 : 1) + output * rate.outputNanoUsd * (long ? 1.5 : 1);
  return Math.ceil(nanoUsd / 1000);
}

function textMessage(value: unknown) {
  if (!isObject(value) || 'audio' in value) return false;
  const content = value.content;
  return content == null || typeof content === 'string' ||
    (Array.isArray(content) && content.every(part => isObject(part) && part.type === 'text' && typeof part.text === 'string'));
}

export type ChatQuote = { body: string; rate: Model; outputLimit: number; maximumMicroUsd: number };

export function quoteChat(catalog: Catalog, provider: string, model: string, endpoint: string, body: Record<string, unknown>): ChatQuote | null {
  if (provider !== 'openai' || endpoint !== 'https://api.openai.com/v1/chat/completions') return null;
  const rate = models.find(item => model === item.name || model === item.snapshot);
  if (!rate) return null;
  const listed = findModel(catalog, provider, rate.name);
  if (listed?.contextTokens !== rate.context || !listed.price ||
      listed.price.inputPerMillion * 1000 !== rate.inputNanoUsd || listed.price.outputPerMillion * 1000 !== rate.outputNanoUsd) return null;
  if (Object.keys(body).some(key => !allowed.has(key)) || !Array.isArray(body.messages) || !body.messages.every(textMessage) ||
      (body.tools !== undefined && (!Array.isArray(body.tools) || !body.tools.every(t => isObject(t) && t.type === 'function'))) ||
      (body.service_tier !== undefined && body.service_tier !== 'default') || (body.n !== undefined && body.n !== 1) ||
      (body.max_tokens !== undefined && body.max_completion_tokens !== undefined)) return null;
  const { max_tokens, max_completion_tokens, stream_options, ...request } = body;
  const outputLimit = max_completion_tokens ?? max_tokens ?? 128000;
  if (typeof outputLimit !== 'number' || !Number.isSafeInteger(outputLimit) || outputLimit < 1 || outputLimit > 128000) return null;
  const wire = JSON.stringify({ ...request, model: rate.snapshot, store: false, service_tier: 'default',
    max_completion_tokens: outputLimit, ...(body.stream === true && { stream_options: { include_usage: true } }) });
  return { body: wire, rate, outputLimit, maximumMicroUsd: cost(rate, rate.context, outputLimit) };
}

export function taskBudget(capMicroUsd: number) {
  const pending = new Map<number, Omit<ChatQuote, 'body'>>();
  let reservedMicroUsd = 0;
  let accountedMicroUsd = 0;
  const remaining = () => capMicroUsd - reservedMicroUsd - accountedMicroUsd;
  return {
    reserve(sequence: number, quote?: ChatQuote | null) {
      if (!quote) return 'unpriced';
      if (quote.maximumMicroUsd > remaining()) return 'spending';
      if (pending.has(sequence)) throw Error('Duplicate task dispatch');
      const { rate, outputLimit, maximumMicroUsd } = quote;
      pending.set(sequence, { rate, outputLimit, maximumMicroUsd });
      reservedMicroUsd += maximumMicroUsd;
      return null;
    },
    cancelUnsent(sequence: number) {
      const hold = pending.get(sequence);
      if (!hold) return;
      pending.delete(sequence);
      reservedMicroUsd -= hold.maximumMicroUsd;
    },
    settle(sequence: number, record: RequestRecord, observed?: string | null) {
      const hold = pending.get(sequence);
      const usage = record.tokens;
      const evidence = record.execution;
      if (evidence?.via !== 'openai' || evidence.upstream !== 'openai' || evidence.completion !== 'complete' ||
          evidence.service !== 'default' || evidence.modelEvidence !== 'matched' || !evidence.usageReported) return null;
      if (!hold || record.outcome !== 'ok' || record.model !== hold.rate.snapshot || observed !== record.model || !usage ||
          !Number.isSafeInteger(usage.in) || usage.in < 1 || usage.in > hold.rate.context ||
          !Number.isSafeInteger(usage.out) || usage.out < 0 || usage.out > hold.outputLimit) return null;
      const charge = cost(hold.rate, usage.in, usage.out);
      pending.delete(sequence);
      reservedMicroUsd -= hold.maximumMicroUsd;
      accountedMicroUsd += charge;
      return charge;
    },
    snapshot: () => ({ capMicroUsd, reservedMicroUsd, accountedMicroUsd, remainingMicroUsd: remaining() }),
  };
}

export type BudgetReceipt = ReturnType<ReturnType<typeof taskBudget>['snapshot']>;
