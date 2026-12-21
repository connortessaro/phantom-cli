import { afterEach, expect, it } from 'vitest';
import { quoteChat, readMicroUsd, taskBudget } from '../../src/agents/task-budget.mts';
import { loadCatalog } from '../../src/catalog/catalog.mts';
import { cleanDirs, tenv } from '../helpers/env.ts';
import { requestRecord } from '../helpers/request-record.ts';
import { pricedRequest } from '../helpers/priced-request.ts';

const endpoint = 'https://api.openai.com/v1/chat/completions';
const catalog = loadCatalog(tenv());
const mini = 'gpt-5.4-mini-2026-03-17';
const frontier = 'gpt-5.4-2026-03-05';
const messages = [{ role: 'user', content: 'task' }];
const quote = (model = mini, fields = {}, url = endpoint) =>
  quoteChat(catalog, 'openai', model, url, { messages, ...fields });
afterEach(cleanDirs);

it('parses micro-USD exactly, including decimal amounts that round down as floats', () => {
  for (let amount = 1; amount <= 10_000_000; amount += 7919) {
    expect(readMicroUsd((amount / 1e6).toFixed(6))).toBe(amount);
  }
  expect(readMicroUsd('999999.999999')).toBe(999999999999);
  expect(readMicroUsd('0.000000')).toBeNull();
});

it('requests one standard-tier completion and binds the price to a snapshot', () => {
  const input = { model: 'phantom', stream: true, stream_options: { include_usage: false }, max_tokens: 32000, tools: [{ type: 'function' }] };
  const result = quote('gpt-5.4-mini', input)!;
  expect(result.maximumMicroUsd).toBe(444000);
  expect(JSON.parse(result.body)).toEqual({
    model: mini, messages, stream: true, stream_options: { include_usage: true }, max_completion_tokens: 32000,
    tools: input.tools, service_tier: 'default', store: false,
  });
  expect(quote(mini)!.maximumMicroUsd).toBe(876000);
  expect(quote(frontier)!.maximumMicroUsd).toBe(8130000);
  expect(quote('gpt-5.4', { max_completion_tokens: 32000 })!.maximumMicroUsd).toBe(5970000);
  expect(quote(mini, { messages: [{content:null}, { content:[{type:'text', text:'task'}] }] })).not.toBeNull();
  expect(quote(mini, { service_tier: 'default', n: 1 })).not.toBeNull();
});

it('refuses other endpoints, stale prices and features with unbounded charges', () => {
  expect(quote(mini, {}, endpoint + '?other')).toBeNull();
  expect(quote('gpt-5.4-mini-next')).toBeNull();
  expect(quoteChat(catalog, 'gateway', mini, endpoint, { messages })).toBeNull();
  expect(quoteChat({}, 'openai', mini, endpoint, { messages })).toBeNull();
  const changed = structuredClone(catalog.openai);
  changed.models['gpt-5.4-mini'].price!.outputPerMillion = 5;
  expect(quoteChat({ openai: changed }, 'openai', mini, endpoint, { messages })).toBeNull();
  for (const fields of [{ n:2 }, { audio:{} }, { tools:[{type:'web_search'}] }, { tools:{} }, { unknown_option:true },
    { messages:[{ content:[{ type:'image_url' }] }] }, { messages:[{ audio:{} }] }, { messages:null }, { messages:[null] },
    { service_tier:'priority' }, { max_tokens:1, max_completion_tokens:1 }, { max_tokens:128001 }, { max_tokens:'1' }, { max_tokens:0 }]) {
    expect(quote(mini, fields)).toBeNull();
  }
});

it('holds the whole amount for unresolved charges and settles each attempt once', () => {
  const budget = taskBudget(876000);
  const first = quote()!;
  expect(budget.reserve(1, first)).toBeNull();
  expect(budget.reserve(2, first)).toBe('spending');
  const record = pricedRequest(mini, 1, 2);
  expect(budget.settle(1, requestRecord({ model: mini, tokens: record.tokens }), mini)).toBeNull();
  for (const observed of [undefined, null, frontier]) expect(budget.settle(1, record, observed)).toBeNull();
  for (const tokens of [null, {in:0, out:1}, {in:400001, out:0}, {in:1, out:-1}, {in:2, out:128001}, {in:0.5, out:1}]) {
    expect(budget.settle(1, { ...record, tokens }, mini)).toBeNull();
  }
  expect(budget.settle(1, { ...record, outcome:'client-closed' }, mini)).toBeNull();
  expect(budget.snapshot()).toEqual({ capMicroUsd:876000, reservedMicroUsd:876000, accountedMicroUsd:0, remainingMicroUsd:0 });
  expect(budget.settle(1, record, mini)).toBe(10);
  const settled = budget.snapshot();
  expect(budget.settle(1, record, mini)).toBeNull();
  expect(budget.snapshot()).toEqual(settled);
  expect(settled).toMatchObject({ accountedMicroUsd:10, reservedMicroUsd:0, remainingMicroUsd:875990 });
});

it('accounts for the long-context surcharge at the exact boundary', () => {
  const budget = taskBudget(40_000_000);
  const full = quote(frontier)!;
  for (const [index, [input, expected]] of [[272000,680015], [272001,1360028]].entries()) {
    expect(budget.reserve(index, full)).toBeNull();
    expect(budget.settle(index, pricedRequest(frontier, input, 1), frontier)).toBe(expected);
  }
});

it('keeps overlapping reservations and settlements inside the cap in every order', () => {
  const cap = 10_000_000;
  for (let seed = 1; seed <= 23; seed++) {
    const ledger = taskBudget(cap);
    const pending = new Map<number, string>();
    for (let step = 1; step <= 50; step++) {
      const which = (seed * step * 17 + 3) % 13;
      const model = which % 3 ? mini : frontier;
      const item = quote(model, { max_completion_tokens: 1 + step * 5 })!;
      const before = ledger.snapshot();
      const result = ledger.reserve(step, item);
      if (item.maximumMicroUsd > before.remainingMicroUsd) {
        expect(result).toBe('spending');
        expect(ledger.snapshot()).toEqual(before);
      } else {
        expect(result).toBeNull();
        pending.set(step, model);
      }
      if (pending.size && which > 3) {
        const [id, served] = Array.from(pending)[which % pending.size];
        pending.delete(id);
        expect(ledger.settle(id, pricedRequest(served, step * 128, 3), served)).toBeGreaterThan(0);
      }
      const { accountedMicroUsd, reservedMicroUsd, remainingMicroUsd } = ledger.snapshot();
      expect(Math.min(accountedMicroUsd, reservedMicroUsd, remainingMicroUsd)).toBeGreaterThanOrEqual(0);
      expect(accountedMicroUsd + reservedMicroUsd + remainingMicroUsd).toBe(cap);
    }
  }
});
