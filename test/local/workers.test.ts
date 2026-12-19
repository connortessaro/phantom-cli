import { afterEach, expect, it, vi } from 'vitest';
import { createWorkerResolver } from '../../src/local/agent-headers.mts';
import { conversationId, phantomPicker } from '../../src/local/decide.mts';
import { localActivity, trackSession } from '../../src/bridge/live.mts';
import { cleanDirs, tenv } from '../helpers/env.ts';
import { requestRecord } from '../helpers/request-record.ts';

afterEach(cleanDirs);
const child = (id: string) => new Headers({
  'thread-id': id, 'session-id': 'root', 'x-codex-parent-thread-id': 'root', 'x-openai-subagent': 'collab_spawn',
  'x-codex-turn-metadata': JSON.stringify({ thread_id: id, session_id: 'root', parent_thread_id: 'root', thread_source: 'subagent', subagent_kind: 'thread_spawn' }),
});
const messages = [{ role: 'user', content: 'same' }];

it('uses stable worker aliases only for verified Codex requests and groups ambiguous workers', () => {
  const identify = createWorkerResolver('0.179.0');
  expect(identify(new Headers())).toBe('Main');
  expect(identify(child('abc'))).toBe('Agent 1');
  expect(identify(child('xyz'))).toBe('Agent 2');
  expect(identify(child('abc'))).toBe('Agent 1');
  expect(identify(child('root'))).toBe('Helpers');
  const conflict = child('abc');
  conflict.set('thread-id', 'xyz');
  expect(identify(conflict)).toBe('Helpers');
  expect(identify(child('a'.repeat(300)))).toBe('Helpers');
  expect(createWorkerResolver('0.180.0')(child('abc'))).toBe('Helpers');
  expect(identify(new Headers({'x-claude-code-agent-id': 'abc'}))).toBe('Helpers');
  for (let i = 3; i <= 64; i++) expect(identify(child(String(i)))).toBe('Agent ' + i);
  expect(identify(child('more'))).toBe('Helpers');
  expect(identify(child('abc'))).toBe('Agent 1');
});

it('isolates holds across identical prompts and coalesces simultaneous decisions for the same step', async () => {
  const askForTier = vi.fn(async () => ({ tier: 'frontier' as const, reason: 'router:dimensions', heldRequests: 2 }));
  const pick = phantomPicker({ askForTier, warn: vi.fn() });
  const one = child('abc');
  const two = child('xyz');
  const a = { worker: 'Agent 1' as const, independent: true };
  const b = { worker: 'Agent 2' as const, independent: true };
  expect(conversationId(one, messages, a.worker)).not.toBe(conversationId(two, messages, b.worker));
  expect(conversationId(one, messages, a.worker)).not.toBe(conversationId(new Headers(), messages));
  const next = [...messages, { role: 'assistant', content: 'after' }];
  await Promise.all([pick(one, messages, a), pick(one, messages, a), pick(one, next, a), pick(two, messages, b)]);
  expect(askForTier.mock.calls).toHaveLength(3);
  await pick(one, next, a);
  await pick(new Headers(), messages);
  expect(askForTier.mock.calls.map((args: unknown[]) => args[3])).toEqual([0, 0, 2, 2, 0]);
  expect(await pick(one, messages, { ...a, independent: false })).toEqual({ tier: 'standard', reason: 'helper' });
  expect(await pick(two, messages, { worker: 'Helpers', independent: true })).toEqual({ tier: 'standard', reason: 'helper' });
});

it('tracks concurrent requests by worker with stable latest activity and no duplicate completions', () => {
  const env = tenv();
  const session = trackSession(env, 'codex', '/example', () => true, vi.fn());
  try {
    const older = session.begin('Agent 1');
    const newer = session.begin('Agent 1');
    const other = session.begin('Agent 2');
    newer.selected('frontier', 'large', 'gateway');
    expect(localActivity(env).sessions[0].workers?.[0]).toMatchObject({ pending: 2, target: { model: 'large' } });
    newer.finish(requestRecord({ model: 'large', picked: 'frontier' }), 'frontier');
    older.finish(requestRecord(), 'standard');
    older.finish(requestRecord(), 'standard');
    other.cancel();
    other.cancel();
    const run = localActivity(env).sessions[0];
    expect(run.completed).toBe(2);
    expect(run.workers).toMatchObject([{ name: 'Agent 1', pending: 0, last: { model: 'large' } }, { name: 'Agent 2', pending: 0, stopped: true }]);
  } finally {
    session.close();
  }
});
