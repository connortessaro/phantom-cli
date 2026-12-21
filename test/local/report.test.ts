import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tenv, cli, cleanDirs } from '../helpers/env.ts';
import { requestLogPaths } from '../../src/local/request-log.mts';
import { parseSince, readRequests, reportText, summarize } from '../../src/local/report.mts';
import type { Env } from '../../src/core/state.mts';
import { localConfigPath } from '../../src/local/config.mts';
import { tracesFolder } from '../../src/local/traces.mts';
import { STARTER_FILE } from '../helpers/fixtures.ts';
import { requestRecord } from '../helpers/request-record.ts';
import { ProviderReader, profile, type Execution, type Settings } from '../../src/local/provider-evidence.mts';

afterEach(cleanDirs);

const standard: Settings = { agent:'opencode', agentVersion:'2.5.1', provider:'openai', model:'mini',
  endpoint:'https://api.openai.com/v1/chat/completions', body:{reasoning_effort:'none'} };

function measured() {
  const reader = new ProviderReader(true, () => 34);
  reader.feed('data: ' + JSON.stringify({model:'mini', service_tier:'default',choices:[{delta:{content:'private-text'}}],
    usage:{prompt_tokens:1,completion_tokens:1,prompt_tokens_details:{cached_tokens:0},completion_tokens_details:{reasoning_tokens:0}}}) + '\n\ndata: [DONE]\n\n');
  reader.done();
  return profile(standard,reader,'ok',80);
}

it('separates request roles, aliases and runs, preserving unknowns and the extra provider attempt', () => {
  const request = requestRecord({stream:true,model:'mini',execution:measured()});
  const worker = { ...request, origin: { role:'worker' as const, worker:1 } };
  const rows = [
    request, {...request, origin:{role:'main' as const}},
    {...worker, priorAttempts:[{status:429,target:'standard' as const,elapsedMs:10,execution:profile(standard,undefined,'upstream-error',10)}]},
    {...worker,picked:'frontier' as const}, {...worker,run:'run_00000002'}, {...worker,origin:{role:'worker' as const,worker:2}},
    {...request,origin:{role:'helper' as const},conversation:null}, {...request,origin:{role:'title' as const}},
    {...request,origin:{role:'generate' as const}}, {...request,origin:{role:'compaction' as const}},
    {...request,origin:{role:'side' as const}},
  ];
  const result = summarize(rows,null);
  expect(result.byRole).toMatchObject([
    {role:'main',requests:1,attempts:1}, {role:'worker',requests:4,attempts:5,standard:3,frontier:1,workers:3},
    {role:'helper',requests:1,attempts:1}, {role:'side',requests:1,attempts:1},
    {role:'title',requests:1,attempts:1}, {role:'compaction',requests:1,attempts:1},
    {role:'generate',requests:1,attempts:1}, {role:'unknown',requests:1,attempts:1},
  ]);
  expect(result.conversations).toMatchObject({count:9,moved_up:1,came_back_down:0});
  expect(result.providerEvidence?.coverage.attempts).toBe(12);
  expect(result.providerEvidence?.groups.filter(g=>g.role==='worker').map(g=>g.coverage.attempts).sort()).toEqual([1,4]);
  const printed = reportText(result);
  expect(printed).toContain('Routing histories');
  expect(printed).toContain('Workers');
  expect(printed).toContain('Side chats');
  expect(printed).not.toContain('message you typed');
  expect(summarize(rows.slice().reverse(),null).byRole).toEqual(result.byRole);
});

it('keeps malformed or private worker metadata out of role summaries', () => {
  const request = requestRecord({execution:measured()});
  const rows = [null, 'private-worker', {}, {role:'private-worker'}, {role:['main']}, {role:'main',worker:4},
    ...[-1,0,1.5,65,'private-worker'].map(worker=>({role:'worker',worker}))].map(origin=>JSON.parse(JSON.stringify({...request,origin})));
  for (const run of [undefined, '', null, { invalid: 'private-worker' }]) {
    rows.push({ ...request, run, origin: { role: 'worker', worker: 1 } });
  }
  const result = summarize(rows,null);
  expect(result.byRole).toMatchObject([{role:'unknown',requests:rows.length,attempts:rows.length}]);
  expect(result.providerEvidence?.groups).toMatchObject([{role:'unknown'}]);
  expect(JSON.stringify(result)).not.toContain('private-worker');
});

it('excludes invalid identities from routing history while counting every request', () => {
  const request = requestRecord();
  const invalid = JSON.parse(JSON.stringify({ ...request, conversation: ['private-worker'] }));
  const result = summarize([request, { ...request, run: '' }, invalid], null);
  expect(result.requests).toBe(3);
  expect(result.conversations.count).toBe(1);
});

it('reports all known attempts including earlier failed dispatches and keeps old logs in the denominator',async()=>{
  const previous=profile(standard,undefined,'upstream-error',18);
  const one=requestRecord({stream:true,model:'mini',execution:measured(),priorAttempts:[{status:429,target:'standard',elapsedMs:18,execution:previous}]});
  const two=requestRecord({stream:true,model:'mini',execution:{...measured(),conditions:'b'.repeat(64),effort:'high'}});
  const env=tenv();
  const {current}=requestLogPaths(env);
  mkdirSync(path.dirname(current), {recursive:true});
  writeFileSync(current,[one,two,requestRecord()].map(row=>JSON.stringify(row)).join('\n'));
  const saved=readRequests(env);
  const result=summarize(saved,null);
  expect(result.providerEvidence?.coverage).toMatchObject({attempts:4,observed:3,full:2,insufficient:1,missing:1,
    streamed:2,firstOutput:2,cached:2,reasoning:2,matched:2});
  expect(result.providerEvidence?.groups).toHaveLength(3);
  expect(result.providerEvidence?.groups.map(g=>[g.requestedModel,g.service,g.effort])).toEqual([
    ['mini','default','none'],[null,null,'none'],['mini','default','high'],
  ]);
  expect(result.providerEvidence?.firstOutputMs).toEqual({p50:34,p95:34});
  expect(result.providerEvidence?.reportedCachedInputTokens).toBe(0);
  expect(result.providerEvidence?.reportedReasoningTokens).toBe(0);
  const json=(await cli(['report','--json'],env)).json();
  expect(json.providerEvidence).toEqual(result.providerEvidence);
  const human=(await cli(['report','--table'],env)).out;
  expect(human).toContain('3/4');
  expect(human).toContain('First output');
  expect(human).toContain('34 ms');
  expect(human+JSON.stringify(json)).not.toMatch(/private-text|api.openai/);
  expect(summarize(saved,new Date('2026-12-01')).providerEvidence).toBeUndefined();
});

it('excludes malformed provider data and never converts missing usage to a zero',()=>{
  const invalid=[{via:'private-vendor'}, {agentVersion:'private-version'}, {conditions:'private-key'},
    {firstOutputMs:-3},{firstOutputMs:300},{cachedInputTokens:400},{reasoningTokens:2},{stream:false}];
  for(const value of invalid) {
    const record=requestRecord({execution:{...measured(),...value} as Execution});
    const result=summarize([record],null);
    expect(result.providerEvidence?.coverage).toMatchObject({attempts:1,observed:0,missing:1});
    expect(result.providerEvidence?.reportedCachedInputTokens).toBeNull();
    expect(result.providerEvidence?.reportedReasoningTokens).toBeNull();
    expect(JSON.stringify(result)+reportText(result)).not.toContain('private-');
  }
});

const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const SONNET = 'anthropic/claude-sonnet-5.5';

function withFixture(): Env {
  const env = tenv();
  const { current, previous } = requestLogPaths(env);
  mkdirSync(path.dirname(current), { recursive: true });
  copyFileSync(path.join(FIXTURES, 'requests.1.jsonl'), previous);
  copyFileSync(path.join(FIXTURES, 'requests.jsonl'), current);
  return env;
}

describe('phantom report', () => {
  it('sums up both files: tiers, each account and model with its timings, reasons, conversations and failures, from lines that older phantoms saved with a mode', async () => {
    const env = withFixture();
    const r = await cli(['report', '--json'], env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      since: null,
      requests: 12,
      from: '2026-11-26T12:00:00.000Z',
      to: '2026-11-28T10:08:00.000Z',
      tiers: { standard: 8, frontier: 4 },
      byRole: [{role:'unknown',requests:12,attempts:12,standard:8,frontier:4,interrupted:1}],
      models: [
        { account: 'gw', model: SONNET, requests: 6, measured_requests: 4, tokens_in: 430, tokens_out: 43, total_ms_p50: 3000, total_ms_p95: 3300, first_byte_ms_p50: 310 },
        { account: 'zai', model: 'glm-5.4', requests: 5, measured_requests: 3, tokens_in: 450, tokens_out: 45, total_ms_p50: 1000, total_ms_p95: 1200, first_byte_ms_p50: 110 },
        { account: 'gw', model: 'deepseek/deepseek-v4.1-flash-1017', requests: 1, measured_requests: 1, tokens_in: 70, tokens_out: 7, total_ms_p50: 1500, total_ms_p95: 1500, first_byte_ms_p50: 400 },
      ],
      reasons: [
        { reason: 'router:auto', requests: 8 },
        { reason: 'said-failed', requests: 2 },
        { reason: 'helper', requests: 1 },
        { reason: 'router:override', requests: 1 },
      ],
      conversations: { count: 6, moved_up: 3, came_back_down: 1, started_on_frontier: 1 },

      failures: [
        { outcome: 'client-closed', status: null, requests: 1 },
        { outcome: 'stream-failed', status: 200, requests: 1 },
        { outcome: 'unreachable', status: null, requests: 1 },
        { outcome: 'upstream-error', status: 401, requests: 1 },
      ],
      improve_ai_model: { on: false, traces_folder: tracesFolder(env), files: 0, bytes: 0 },
    });
  });

  it("still sums up the requests when local.json can't be read, and says it can't tell whether Improve AI model is on", async () => {
    const env = withFixture();
    writeFileSync(localConfigPath(env), '{ not json');
    const r = await cli(['report', '--json'], env);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ requests: 12, improve_ai_model: { on: null, files: 0 } });
    expect((await cli(['report', '--table'], env)).code).toBe(0);
  });

  it('says whether Improve AI model is on, and how many trace files and bytes are saved', async () => {
    const env = withFixture();
    writeFileSync(localConfigPath(env), JSON.stringify({ ...STARTER_FILE, improveAiModel: true }));
    mkdirSync(tracesFolder(env), { recursive: true });
    writeFileSync(path.join(tracesFolder(env), '2026-11-30.run_00000001.jsonl'), '{"v":1}\n');
    const r = await cli(['report', '--json'], env);
    expect(JSON.parse(r.out).improve_ai_model).toEqual({ on: true, traces_folder: tracesFolder(env), files: 1, bytes: 8 });
    expect((await cli(['report', '--table'], env)).out).toContain(tracesFolder(env));
  });

  it('--since a date counts only the requests from that day on', async () => {
    const r = await cli(['report', '--since', '2026-11-27', '--json'], withFixture());
    const report = JSON.parse(r.out);
    expect(report.requests).toBe(9);
    expect(report.from).toBe('2026-11-28T10:00:00.000Z');
    expect(report.conversations).toEqual({ count: 5, moved_up: 2, came_back_down: 0, started_on_frontier: 1 });
    expect(report.since).toBe('2026-11-27T00:00:00.000Z');
  });

  it('--since 1h, 1d or 7d counts back from now', () => {
    const now = new Date('2026-11-28T12:00:00.000Z');
    expect(parseSince('1h', now).toISOString()).toBe('2026-11-28T11:00:00.000Z');
    expect(parseSince('1d', now).toISOString()).toBe('2026-11-27T12:00:00.000Z');
    expect(parseSince('7d', now).toISOString()).toBe('2026-11-21T12:00:00.000Z');
    const records = readRequests(withFixture());
    expect(summarize(records, parseSince('1d', now)).requests).toBe(9);
    expect(summarize(records, parseSince('1h', now)).requests).toBe(0);
    for (const bad of ['yesterday', '1w', '2026-13-45', '2026-02-31', '']) expect(() => parseSince(bad, now)).toThrow(/--since/);
  });

  it('--since further back than a date can go says so plainly', async () => {
    const r = await cli(['report', '--since', '200000000d', '--json'], tenv());
    expect(r.code).not.toBe(0);
    expect(JSON.parse(r.err || r.out).error.code).toBe('local_report_since');
  });

  it('--since keeps a request saved at exactly that time, and drops one a millisecond earlier', () => {
    const since = new Date('2026-11-28T10:00:00.000Z');
    expect(summarize([requestRecord({ at: '2026-11-28T10:00:00.000Z' })], since).requests).toBe(1);
    expect(summarize([requestRecord({ at: '2026-11-28T09:59:59.999Z' })], since).requests).toBe(0);
  });

  it('skips a line that is not a whole record', () => {
    const env = tenv();
    const { current } = requestLogPaths(env);
    mkdirSync(path.dirname(current), { recursive: true });
    const lines = ['null', '[]', '42', '"text"', '{"at":"2026-11-28T10:00:00.000Z"}', '{"ms":{"total":5}}', '{"at":5,"ms":{"total":5}}', '{"at":"2026-11-28T10:00:00.000Z","ms":{"total":"5"}}'];
    writeFileSync(current, [JSON.stringify(requestRecord()), ...lines, ''].join('\n'));
    expect(readRequests(env)).toEqual([requestRecord()]);
  });

  it('skips a line with a time and a total but a field the report reads missing or of the wrong kind', async () => {
    const env = tenv();
    const { current } = requestLogPaths(env);
    mkdirSync(path.dirname(current), { recursive: true });
    const { account: _account, ...noAccount } = requestRecord();
    const bad = [requestRecord({ picked: 'banana' as never }), requestRecord({ model: 7 as never }), noAccount, requestRecord({ at: 'not a time' }), requestRecord({ outcome: null as never })];
    writeFileSync(current, [requestRecord(), ...bad].map((r) => JSON.stringify(r)).join('\n') + '\n');
    expect(readRequests(env)).toEqual([requestRecord()]);
    const r = await cli(['report', '--json'], env);
    const report = JSON.parse(r.out);
    expect(report.requests).toBe(1);
    expect(report.tiers).toEqual({ standard: 1, frontier: 0 });
    expect(r.err).toBe('5 lines of the request log could not be read, so the report leaves them out.\n');
  });

  it('counts a line cut off mid-write, and says nothing when every line is a record', async () => {
    expect((await cli(['report', '--json'], withFixture())).err).toBe('1 line of the request log could not be read, so the report leaves it out.\n');
    const env = tenv();
    const { current } = requestLogPaths(env);
    mkdirSync(path.dirname(current), { recursive: true });
    writeFileSync(current, JSON.stringify(requestRecord()) + '\n');
    expect((await cli(['report', '--json'], env)).err).toBe('');
  });

  it('counts router:unavailable by its cause, and explains it in plain words, whichever tier the request went to', () => {
    const records = [
      requestRecord({ id: 'r_1', reason: 'router:unavailable', because: 'timed-out' }),
      requestRecord({ id: 'r_2', reason: 'router:unavailable', because: 'timed-out', picked: 'frontier', account: 'gw', model: SONNET }),
      requestRecord({ id: 'r_3', reason: 'router:unavailable', because: 'key-refused' }),
      requestRecord({ id: 'r_4', reason: 'router:unavailable' }),
      requestRecord({ id: 'r_6', reason: 'router:unavailable', because: 'zai:429' }),
      requestRecord({ id: 'r_5' }),
    ];
    const report = summarize(records, null);
    expect(report.reasons).toEqual([
      {
        reason: 'router:unavailable',
        requests: 5,
        because: [
          { cause: 'not-saved', requests: 2 },
          { cause: 'timed-out', requests: 2 },
          { cause: 'key-refused', requests: 1 },
        ],
      },
      { reason: 'router:auto', requests: 1 },
    ]);
    expect(reportText(report)).toContain('  router:unavailable: 5, no tier from PHANTOM: 2 cause not saved, 2 no answer within 5 seconds, 1 PHANTOM key refused');
  });

  it('sums up 50,000 requests in well under a second', () => {
    const records = Array.from({ length: 50_000 }, (_, n) =>
      requestRecord({ at: new Date(Date.UTC(2026, 10, 1) + n * 1000).toISOString(), conversation: `c_${Math.floor(n / 5)}`, ...(n % 2 ? { account: 'gw', model: SONNET } : {}) }),
    );
    const start = performance.now();
    const report = summarize(records, null);
    const ms = performance.now() - start;
    expect(report.models.map((m) => m.requests)).toEqual([25_000, 25_000]);
    expect(report.conversations.count).toBe(10_000);
    expect(ms).toBeLessThan(500);
  });

  it('the screen: plain words, and a short note when nothing was saved', async () => {
    const r = await cli(['report', '--table'], withFixture());
    expect(r.code).toBe(0);
    expect(r.out).toContain('12 requests');
    const empty = summarize([], null);
    expect(empty.requests).toBe(0);
    expect(reportText(empty)).toMatch(/No requests/);
    expect(JSON.parse((await cli(['report', '--json'], tenv())).out).requests).toBe(0);
    expect((await cli(['report', '--since'], tenv())).err).toMatch(/--since/);
  });

  describe('times read month day year', () => {
    const evening = requestRecord({ at: '2026-12-01T19:01:00.000Z' });
    const nextMorning = requestRecord({ at: '2026-12-02T00:40:00.000Z', id: 'r_00000002' });

    it('the range of the saved requests', () => {
      const [first] = reportText(summarize([evening, nextMorning], null)).split('\n');
      expect(first).toBe('2 requests, from Dec 1, 2026 19:01 UTC to Dec 2, 2026 00:40 UTC.');
    });

    it('the --since time, beside the range and when nothing is left', () => {
      const since = new Date('2026-12-01T00:00:00.000Z');
      const [first] = reportText(summarize([evening, nextMorning], since)).split('\n');
      expect(first).toBe('2 requests, from Dec 1, 2026 19:01 UTC to Dec 2, 2026 00:40 UTC (since Dec 1, 2026 00:00 UTC).');
      expect(reportText(summarize([evening], new Date('2026-12-09T08:05:00.000Z')))).toBe('No requests saved since Dec 9, 2026 08:05 UTC.');
    });

    it('every month has its own short name', () => {
      const names = Array.from({ length: 12 }, (_, month) => {
        const at = new Date(Date.UTC(2026, month, 15, 12, 0)).toISOString();
        return reportText(summarize([requestRecord({ at })], null)).match(/from (\w+) /)![1];
      });
      expect(names).toEqual(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
    });
  });
});

it('distinguishes absent usage, measured zero, and partial totals', () => {
  const missing = requestRecord({ tokens: null });
  const zero = requestRecord({ tokens: {in:0,out:0} });
  expect(summarize([missing],null).models[0]).toMatchObject({tokens_in:null,tokens_out:null,measured_requests:0});
  expect(reportText(summarize([missing],null))).toContain('usage unavailable');
  expect(reportText(summarize([zero],null))).toContain('0 tokens in, 0 out');
  expect(reportText(summarize([missing,zero],null))).toContain('1/2 measured');
});

it('counts requests inside the window and uses earlier steps of active tasks', () => {
  const history = [requestRecord(),requestRecord({conversation:'other'}),requestRecord({at:'2026-11-28T10:01:00Z',picked:'frontier'}),requestRecord({at:'2026-11-28T10:02:00Z'})];
  expect(summarize(history,new Date('2026-11-28T10:00:30Z'))).toMatchObject({
    requests:2,tiers:{standard:1,frontier:1},conversations:{count:1,started_on_frontier:0,moved_up:1,came_back_down:1}
  });
});
