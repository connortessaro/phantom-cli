import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import path from 'node:path';
import { appendFileSync, mkdirSync } from 'node:fs';
import { tenv, cli, cleanDirs, type Env } from '../helpers/env.ts';
import { BASE, json } from '../helpers/fetch.ts';
import { tracesFolder } from '../../src/local/traces.mts';
import { saveMadeKey } from '../helpers/old-keys.ts';

type Message = { role?: string; content?: unknown };
type Asked = { url: string; key: string | null; session: string | null; messages: Message[]; sensitivity: string };

let asked: Asked[] = [];
let keysMade = 0;
let answer: ((question: Asked) => Response) | null = null;

function fakeServerTier(question: Asked, held: Set<string>): { tier: string; reason: string } {
  const lastUser = question.messages.findLast((m) => m.role === 'user');
  if (question.messages.at(-2)?.role === 'assistant' && /still broken/.test(String(lastUser?.content))) return { tier: 'frontier', reason: 'said-failed' };
  if (question.session && held.has(question.session)) return { tier: 'frontier', reason: 'router:capable_hold' };
  const last = question.messages.at(-1);
  const errors = last?.role === 'tool' ? (String(last.content).match(/error/g) ?? []).length : 0;
  const up = errors >= (question.sensitivity === 'strict' ? 1 : 2);
  if (up && question.session) held.add(question.session);
  return up ? { tier: 'frontier', reason: 'router:dimensions' } : { tier: 'standard', reason: 'router:fall_open' };
}

const realFetch = globalThis.fetch;
beforeEach(() => {
  asked = [];
  keysMade = 0;
  answer = null;
  const held = new Set<string>();
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === `${BASE}/cli-keys` && init.method === 'POST') {
      keysMade++;
      return json({ api_key: 'sk-phantom-made' }, 201);
    }
    if (url !== `${BASE}/tier` || init.method !== 'POST') throw new Error(`replay called ${url}`);
    const headers = new Headers(init.headers);
    const body = JSON.parse(String(init.body)) as { messages: Message[]; sensitivity: string };
    const question = { url, key: headers.get('authorization'), session: headers.get('x-phantom-session'), ...body };
    asked.push(question);
    return answer ? answer(question) : json(fakeServerTier(question, held));
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  cleanDirs();
});

const user = (content: string) => ({ role: 'user', content });
const call = (id: string) => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'bash', arguments: '{}' } }] });
const result = (id: string, content: string) => ({ role: 'tool', tool_call_id: id, content });

const trace = (n: number, run: string, conversation: string, messages: unknown[], picked: 'standard' | 'frontier', reason: string) => ({
  v: 1,
  id: `r_0000000${n}`,
  run,
  conversation,
  at: `2026-11-30T10:00:0${n}.000Z`,
  phantom: '1.6.3',
  router_version: 'c6a372d12946',
  sensitivity: 'balanced',
  tiers: { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' } },
  decision: { picked, reason, router: null },
  request: { model: 'phantom', messages },
  answer: { account: 'zai', model: 'glm-5.4', status: 200, outcome: 'ok', text: 'ok', reasoning: null, tool_calls: [], finish_reason: 'stop', usage: null, ms: { decide: 1, first_byte: 2, total: 3 } },
});

const task = [user('Fix the build'), call('a'), result('a', 'error: missing module')];
const FIXTURE = [
  trace(1, 'run_aaaa0001', 'c_00000001', [user('Fix the build')], 'standard', 'router:fall_open'),
  trace(2, 'run_aaaa0001', 'c_00000001', task, 'standard', 'router:fall_open'),
  trace(3, 'run_aaaa0001', 'c_00000001', [...task, call('b'), result('b', 'ok')], 'standard', 'router:fall_open'),
  trace(4, 'run_aaaa0001', 'c_00000002', [user('Explore the repo')], 'standard', 'helper'),
  trace(5, 'run_bbbb0002', 'c_00000003', [user('Fix it'), { role: 'assistant', content: 'Done.' }, user('still broken')], 'frontier', 'said-failed'),
  trace(6, 'run_bbbb0002', 'c_00000004', [user('hello')], 'frontier', 'router:dimensions'),
];

function saveTraces(env: Env, lines: { at: string; run: string }[]): void {
  mkdirSync(tracesFolder(env), { recursive: true });
  for (const line of lines) appendFileSync(path.join(tracesFolder(env), `${line.at.slice(0, 10)}.${line.run}.jsonl`), JSON.stringify(line) + '\n');
}

function withTraces(lines: Array<{ at: string; run: string } & Record<string, unknown>> = FIXTURE, extra: Env = {}): Env {
  const env = tenv(extra);
  saveMadeKey(env, 'sk-phantom-test');
  saveTraces(env, lines);
  return env;
}

describe('phantom replay', () => {
  it("asks Phantom's server for each replayed request's tier, on the Phantom key, twice (once per pass) with the trace's messages, and never for a helper's", async () => {
    const r = await cli(['replay', '--json'], withTraces());
    expect(r.code, r.err).toBe(0);
    const notHelpers = FIXTURE.filter((t) => t.decision.reason !== 'helper');
    expect(asked).toHaveLength(notHelpers.length * 2);
    expect(new Set(asked.map((a) => a.key))).toEqual(new Set(['Bearer sk-phantom-test']));
    expect(asked.map((a) => a.messages)).toEqual(notHelpers.flatMap((t) => [t.request.messages, t.request.messages]));
    const sessions = new Set(asked.map((a) => a.session));
    expect(sessions.size).toBe(6);
  });

  it('without a Phantom key: makes one once, on first use, and asks every tier on it', async () => {
    const env = tenv();
    saveTraces(env, FIXTURE);
    const r = await cli(['replay', '--json'], env);
    expect(r.code, r.err).toBe(0);
    expect(keysMade).toBe(1);
    expect(new Set(asked.map((a) => a.key))).toEqual(new Set(['Bearer sk-phantom-made']));
  });

  it("stops at the first request Phantom's server doesn't answer, instead of counting Frontier picks it never made", async () => {
    answer = () => json({ error: 'invalid_key' }, 401);
    const r = await cli(['replay', '--json'], withTraces());
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("Phantom AI refused this computer's Phantom key (HTTP 401), so phantom makes a new one on the next try.");
    expect(asked).toHaveLength(2);
  });

  it('with no changes: every trace goes through the tier decision again, and the self-check counts picks that differ from the live ones', async () => {
    const r = await cli(['replay', '--json'], withTraces());
    expect(r.code, r.err).toBe(0);
    expect(r.json()).toEqual({
      since: null,
      traces: 6,
      warm_up: 0,
      skipped: 0,
      from: '2026-11-30T10:00:01.000Z',
      to: '2026-11-30T10:00:06.000Z',
      settings: { sensitivity: null, max_move_up_tokens: 40_000 },
      recorded: { sensitivity: ['balanced'] },
      self_check: { differ: 1, ids: ['r_00000006'] },
      frontier: { live: 2, as_recorded: 1, with_changes: 1 },
      changed: [],
    });
  });
  it('--sensitivity strict: the requests that move up, and the hold that keeps them there, without leaking into the self-check', async () => {
    const r = await cli(['replay', '--sensitivity', 'strict', '--json'], withTraces());
    expect(r.code, r.err).toBe(0);
    const report = r.json();
    expect(report.settings).toEqual({ sensitivity: 'strict', max_move_up_tokens: 40_000 });
    expect(report.self_check.differ).toBe(1);
    expect(report.frontier).toEqual({ live: 2, as_recorded: 1, with_changes: 3 });
    expect(report.changed).toEqual([
      { id: 'r_00000002', at: '2026-11-30T10:00:02.000Z', run: 'run_aaaa0001', conversation: 'c_00000001', before: { tier: 'standard', reason: 'router:fall_open' }, after: { tier: 'frontier', reason: 'router:dimensions' } },
      { id: 'r_00000003', at: '2026-11-30T10:00:03.000Z', run: 'run_aaaa0001', conversation: 'c_00000001', before: { tier: 'standard', reason: 'router:fall_open' }, after: { tier: 'frontier', reason: 'router:capable_hold' } },
    ]);
    const text = await cli(['replay', '--sensitivity', 'strict', '--table'], withTraces());
    expect(text.out).toContain('r_00000002');
    expect(text.out).toContain('r_00000003');
  });

  it('--max-move-up-tokens: a lower limit holds a move up on Standard; replays each trace at the sensitivity it was recorded with unless told', async () => {
    const env = withTraces([{ ...trace(1, 'run_aaaa0001', 'c_00000001', task, 'frontier', 'router:dimensions'), sensitivity: 'strict' }]);
    const same = (await cli(['replay', '--json'], env)).json();
    expect(same).toMatchObject({ recorded: { sensitivity: ['strict'] }, self_check: { differ: 0 }, changed: [] });
    const r = await cli(['replay', '--max-move-up-tokens', '5', '--json'], env);
    expect(r.json().changed).toEqual([expect.objectContaining({ before: { tier: 'frontier', reason: 'router:dimensions' }, after: { tier: 'standard', reason: 'too-large' } })]);
  });

  it('--since keeps only the traces from then on', async () => {
    const early = { ...FIXTURE[0], run: 'run_cccc0003', at: '2026-11-20T10:00:00.000Z' };
    const env = withTraces([early, ...FIXTURE.slice(1)]);
    expect((await cli(['replay', '--json'], env)).json().traces).toBe(6);
    expect((await cli(['replay', '--since', '2026-11-30', '--json'], env)).json().traces).toBe(5);
  });

  it("--since partway through a run: the run's earlier traces set up its holds, uncounted, so the self-check stays exact", async () => {
    const moved = trace(1, 'run_aaaa0001', 'c_00000001', [user('Fix the build'), call('a'), result('a', 'error error')], 'frontier', 'router:dimensions');
    const held = trace(2, 'run_aaaa0001', 'c_00000001', [user('Fix the build'), call('a'), result('a', 'error error'), call('b'), result('b', 'ok')], 'frontier', 'router:capable_hold');
    const env = withTraces([{ ...moved, at: '2026-11-29T23:59:00.000Z' }, { ...held, at: '2026-11-30T00:01:00.000Z' }]);
    const r = (await cli(['replay', '--since', '2026-11-30', '--json'], env)).json();
    expect(r).toMatchObject({ traces: 1, warm_up: 1, self_check: { differ: 0 }, frontier: { live: 1, as_recorded: 1 } });
  });

  it("from and to are the earliest and latest trace, whichever run's file is read first", async () => {
    const early = trace(1, 'run_ffff0001', 'c_00000001', [user('a')], 'standard', 'router:fall_open');
    const late = trace(2, 'run_0000ffff', 'c_00000002', [user('b')], 'standard', 'router:fall_open');
    const r = (await cli(['replay', '--json'], withTraces([early, late]))).json();
    expect(r).toMatchObject({ from: early.at, to: late.at });
  });

  it('skips and counts a line that parses but is not a whole trace, instead of stopping', async () => {
    const env = withTraces();
    appendFileSync(path.join(tracesFolder(env), '2026-11-30.run_aaaa0001.jsonl'), JSON.stringify({ v: 1, id: 'r_00000009', run: 'run_aaaa0001', at: '2026-11-30T11:00:00.000Z', sensitivity: 'balanced' }) + '\n');
    const r = await cli(['replay', '--json'], env);
    expect(r.code, r.err).toBe(0);
    expect(r.json()).toMatchObject({ traces: 6, skipped: 1 });
  });

  it('with no traces: says where traces are saved and how to turn saving on, and exits 0', async () => {
    const env = tenv();
    const r = await cli(['replay', '--json'], env);
    expect(r.code).toBe(0);
    expect(keysMade).toBe(0);
    expect(r.json()).toMatchObject({ traces: 0, changed: [] });
    expect((await cli(['replay', '--table'], env)).out).toContain('phantom settings --improve-ai-model on');
  });

  it('refuses a setting it does not know', async () => {
    const env = withTraces();
    expect((await cli(['replay', '--sensitivity', 'loud'], env)).error().code).toBe('replay_usage');
    expect((await cli(['replay', '--max-move-up-tokens', 'many'], env)).error().code).toBe('replay_usage');
    expect((await cli(['replay', '--max-move-up-tokens'], env)).error().code).toBe('replay_usage');
    expect((await cli(['replay', '--since'], env)).error().code).toBe('local_report_since');
  });
});
