import { it, expect, afterEach, vi } from 'vitest';
import { tenv, cleanDirs } from '../helpers/env.ts';
import type { RequestRecord } from '../../src/local/request-log.mts';
import type { TraceInput } from '../../src/local/traces.mts';

let appends = 0;
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    appendFile: async (file: string, text: string, options: Parameters<typeof real.appendFile>[2]) => {
      appends++;
      if (appends === 2) {
        await real.appendFile(file, text.slice(0, Math.floor(text.length / 2)), options);
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }
      return real.appendFile(file, text, options);
    },
  };
});
const { readTraces, traceLog } = await import('../../src/local/traces.mts');

afterEach(cleanDirs);

function chat(requests: number): unknown[][] {
  const all: unknown[][] = [];
  let messages: unknown[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'go' }];
  for (let i = 0; i < requests; i++) {
    all.push(messages);
    messages = [...messages, { role: 'assistant', content: `step ${i}` }, { role: 'user', content: `more ${i}` }];
  }
  return all;
}

const input = (n: number, messages: unknown[]): TraceInput => ({
  record: {
    v: 2,
    at: `2026-11-30T10:00:0${n}.000Z`,
    id: `r_0000000${n}`,
    run: 'run_00000001',
    phantom: '1.6.3',
    sensitivity: 'balanced',
    conversation: 'c_aaaa0001',
    messages: messages.length,
    stream: false,
    picked: 'standard',
    reason: 'router:fall_open',
    account: 'zai',
    model: 'glm-5.4',
    status: 200,
    outcome: 'ok',
    ms: { decide: 1, first_byte: 1, total: 1 },
    tokens: null,
  } as RequestRecord,
  tiers: { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'gw', model: 'anthropic/claude-sonnet-5.5' } },
  request: { model: 'phantom', messages },
  received: { sse: false, text: '{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}' },
});

it('a write the disk cut off half-way loses only that line: every later line of the chat reads back', async () => {
  const env = tenv();
  const warnings: string[] = [];
  const log = traceLog({ env, warn: (line) => warnings.push(line) });
  chat(7).forEach((messages, i) => log.write(input(i + 1, messages)));
  await log.idle();
  let bad = 0;
  const ids: string[] = [];
  for await (const trace of readTraces(env, null, () => bad++)) ids.push(trace.id);
  expect(ids).toEqual(['r_00000001', 'r_00000003', 'r_00000004', 'r_00000005', 'r_00000006', 'r_00000007']);
  expect(bad).toBe(1);
  expect(warnings).toHaveLength(1);
});
