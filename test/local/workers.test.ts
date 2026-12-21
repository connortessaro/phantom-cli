import { afterEach, expect, it, vi } from 'vitest';
import { agentSession, createWorkerResolver, openCodeRequestKind, type OpenCodeRequestKind } from '../../src/local/agent-headers.mts';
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

it('keeps ambiguous auxiliary calls out of the primary routing history and retry cache', async () => {
  const askForTier = vi.fn(async () => ({ tier: 'frontier' as const, reason: 'fixture', heldRequests: 2 }));
  const pick = phantomPicker({ askForTier, warn: () => {} });
  const headers = new Headers({ 'x-phantom-session': 'do-not-forward', 'thread-id': 'thread' });
  const scope = { worker: 'Main' as const, independent: true };
  await pick(headers, messages, scope);
  for (let n = 0; n < 2; n++) await pick(headers, messages, { ...scope, kind: 'unknown' });
  await pick(headers, [...messages, { role:'assistant', content:'next' }], scope);
  expect(askForTier.mock.calls.map((args: unknown[]) => [args[1], args[3]])).toEqual([
    ['do-not-forward',0], [null,0], [null,0], ['do-not-forward',2],
  ]);
});

it('uses stable worker aliases only for verified Codex requests and groups ambiguous workers', () => {
  const identify = createWorkerResolver({ agent: 'codex', codexVersion: '0.179.0' });
  expect(identify(new Headers())).toBe('Main');
  expect(identify(child('abc'))).toBe('Agent 1');
  expect(identify(child('xyz'))).toBe('Agent 2');
  expect(identify(child('abc'))).toBe('Agent 1');
  expect(identify(child('root'))).toBe('Helpers');
  const conflict = child('abc');
  conflict.set('thread-id', 'xyz');
  expect(identify(conflict)).toBe('Helpers');
  expect(identify(child('a'.repeat(300)))).toBe('Helpers');
  expect(createWorkerResolver({ agent: 'codex', codexVersion: '0.180.0' })(child('abc'))).toBe('Helpers');
  expect(identify(new Headers({'x-claude-code-agent-id': 'abc'}))).toBe('Helpers');
  for (let i = 3; i <= 64; i++) expect(identify(child(String(i)))).toBe('Agent ' + i);
  expect(identify(child('more'))).toBe('Helpers');
  expect(identify(child('abc'))).toBe('Agent 1');
});

it('scopes Claude Code workers to an approved launch, session, version and worker ID', () => {
  const identify = createWorkerResolver({ agent: 'claude', independent: true });
  const id = 'a1234567890abcdef';
  const worker = (agent = id, session = '01234567-890a-4bcd-9876-543210fedcba') => new Headers({
    'x-claude-code-agent-id': agent, 'x-claude-code-session-id': session,
  });
  expect(identify(worker(), '2.1.353')).toBe('Agent 1');
  expect(identify(worker('aaa0123456789abcd'), '2.1.353')).toBe('Agent 2');
  expect(identify(worker(), '2.1.353')).toBe('Agent 1');
  expect(identify(worker(id, '01234567-890a-4bcd-9876-543210fedcbb'), '2.1.353')).toBe('Agent 3');
  expect(identify(worker(), '2.1.354')).toBe('Helpers');
  expect(identify(worker())).toBe('Helpers');
  expect(identify(worker(id, ''), '2.1.353')).toBe('Helpers');
  expect(identify(worker(id, 'not-a-session'), '2.1.353')).toBe('Helpers');
  for (const invalid of ['', id.slice(1), id + '0', 'b' + id.slice(1), id + ',' + id]) {
    expect(identify(worker(invalid), '2.1.353')).toBe('Helpers');
  }
  const conflict = worker();
  conflict.set('x-opencode-parent-session-id', 'parent');
  expect(identify(conflict, '2.1.353')).toBe('Helpers');
  expect(createWorkerResolver({ agent: 'pi', independent: true })(worker(), '2.1.353')).toBe('Helpers');
  expect(createWorkerResolver({ agent: 'claude' })(worker(), '2.1.353')).toBe('Helpers');
});

it('keeps identical Pi tasks independent only with approved, unambiguous worker metadata', async () => {
  const header = 'x-phantom-pi-process';
  const worker = (id: string) => new Headers({ [header]: id });
  const first = worker('01234567-890a-4bcd-9876-543210fedcba');
  const second = worker('01234567-890a-4bcd-9876-543210fedcbb');
  const identify = createWorkerResolver({ agent: 'pi', independent: true });
  const version = '1.7.0';
  expect(identify(new Headers(), version)).toBe('Helpers');
  expect(identify(worker('main'), version)).toBe('Main');
  expect(createWorkerResolver({ agent: 'pi' })(worker('main'), version)).toBe('Main');
  expect(identify(new Headers({[header]:'main','x-opencode-parent-session-id':'root'}), version)).toBe('Helpers');
  expect(identify(first, version)).toBe('Agent 1');
  expect(identify(second, version)).toBe('Agent 2');
  expect(identify(first, version)).toBe('Agent 1');
  expect(identify(first, '1.7.1')).toBe('Helpers');
  expect(createWorkerResolver({ agent: 'pi' })(first, version)).toBe('Helpers');
  expect(createWorkerResolver({ agent: 'opencode', independent: true })(first, version)).toBe('Helpers');
  for (const id of ['', 'unknown', '01234567-890a-1bcd-9876-543210fedcbb', 'raw-private-data']) {
    expect(identify(worker(id), version)).toBe('Helpers');
  }
  const mixed = new Headers(first);
  mixed.set('x-claude-code-agent-id', 'a1234567890abcdef');
  expect(identify(mixed, version)).toBe('Helpers');
  const askForTier = vi.fn(async () => ({ tier: 'frontier' as const, reason: 'fixture', heldRequests: 2 }));
  const pick = phantomPicker({ askForTier, warn: vi.fn() });
  const send = (headers: Headers, history = messages) => pick(headers, history, { worker: identify(headers, version), independent: true });
  await Promise.all([send(first), send(second), send(first), send(worker('main'))]);
  await send(first, [...messages, { role: 'assistant', content: 'changed' }]);
  expect(askForTier.mock.calls.map((args: unknown[]) => [args[1], args[3]])).toEqual([[null, 0], [null, 0], [null, 0], [null, 2]]);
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
  await Promise.all([pick(one, messages, a), pick(one, next, a), pick(one, messages, a), pick(two, messages, b)]);
  expect(askForTier.mock.calls).toHaveLength(3);
  await pick(one, next, a);
  await pick(new Headers(), messages);
  expect(askForTier.mock.calls.map((args: unknown[]) => args[3])).toEqual([0, 0, 2, 0]);
  expect(await pick(one, messages, { ...a, independent: false })).toEqual({ tier: 'standard', reason: 'helper' });
  expect(await pick(two, messages, { worker: 'Helpers', independent: true })).toEqual({ tier: 'standard', reason: 'helper' });
});

it('separates OpenCode roles and uses the session ID rather than the shared affinity', async () => {
  const headers = (session: string, kind: OpenCodeRequestKind, parent?: string) => new Headers({
    'x-opencode-session': 'parent',
    'x-opencode-session-id': session,
    'x-phantom-opencode-request-kind': kind,
    ...(parent && { 'x-opencode-parent-session-id': parent }),
  });
  const askForTier = vi.fn(async () => ({ tier: 'frontier' as const, reason: 'fixture', heldRequests: 2 }));
  const identify = createWorkerResolver({ agent: 'opencode' });
  const pick = phantomPicker({ askForTier, warn: vi.fn() });
  const main = headers('parent', 'primary');
  const worker = headers('child', 'primary', 'parent');
  const second = headers('other-child', 'primary', 'parent');
  expect(agentSession(worker)).toBe('child');
  expect(identify(worker)).toBe('Agent 1');
  expect(identify(second)).toBe('Agent 2');
  expect(identify(headers('parent', 'primary', 'parent'))).toBe('Helpers');
  expect(identify(headers('child', 'primary', 'invalid/parent'))).toBe('Helpers');
  expect(createWorkerResolver()(worker)).toBe('Helpers');
  expect(openCodeRequestKind(new Headers({ 'x-phantom-opencode-request-kind': 'unknown' }))).toBeUndefined();
  const route = (request: Headers, history = messages, independent = true) =>
    pick(request, history, { worker: identify(request), independent, kind: openCodeRequestKind(request) });
  await route(main);
  expect(await route(headers('parent', 'title'))).toEqual({ tier: 'standard', reason: 'helper' });
  await route(headers('parent', 'generate'));
  await route(headers('parent', 'compaction'));
  expect(await route(worker, messages, false)).toEqual({ tier: 'standard', reason: 'helper' });
  await route(worker);
  await route(second);
  await route(main, [...messages, { role: 'assistant', content: 'next step' }]);
  expect(askForTier.mock.calls.map((args: unknown[]) => [args[1], args[3]])).toEqual([
    ['parent', 0], [null, 0], [null, 0], [null, 0], [null, 0], ['parent', 2],
  ]);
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
