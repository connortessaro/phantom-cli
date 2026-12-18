import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tenv, cleanDirs } from '../helpers/env.ts';
import { stateDir } from '../../src/core/state.mts';
import type { RequestRecord } from '../../src/local/request-log.mts';
import { readTraces, traceLog, tracesFolder, tracesSize, type TraceInput } from '../../src/local/traces.mts';

afterEach(cleanDirs);

const TIERS = { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'gw', model: 'anthropic/claude-sonnet-5.5' } };

const input = (day: string, n = 1, received = '{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}', run = 'run_00000001'): TraceInput => ({
  record: {
    v: 2,
    at: `${day}T10:00:0${n}.000Z`,
    id: `r_0000000${n}`,
    run,
    phantom: '1.6.3',
    sensitivity: 'balanced',
    conversation: 'c_aaaa0001',
    messages: 1,
    stream: false,
    picked: 'standard',
    reason: 'router:fall_open',
    account: 'zai',
    model: 'glm-5.4',
    status: 200,
    outcome: 'ok',
    ms: { decide: 2, first_byte: 100, total: 300 },
    tokens: { in: 5, out: 1 },
    signals: { messages: 1, user_turns: 1, tool_calls: 0, tool_errors_last_turn: 0, images: 0, tokens_est: 10 },
  } as RequestRecord,
  tiers: TIERS,
  request: { model: 'phantom', messages: [{ role: 'user', content: `task ${n}` }] },
  received: { sse: false, text: received },
});

const linesOf = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe('local/traces: the trace log', () => {
  it('writes one line per request to traces/<day>.<run>.jsonl, files mode 600 in folders mode 700', async () => {
    const env = tenv();
    const log = traceLog({ env, warn: () => {} });
    log.write(input('2026-11-29', 1));
    log.write(input('2026-11-30', 2));
    await log.idle();
    const folder = tracesFolder(env);
    expect(folder).toBe(path.join(stateDir(env), 'local', 'traces'));
    expect(readdirSync(folder).sort()).toEqual(['2026-11-29.run_00000001.jsonl', '2026-11-30.run_00000001.jsonl']);
    const [line] = linesOf(path.join(folder, '2026-11-29.run_00000001.jsonl'));
    expect(line).toEqual({
      v: 2,
      id: 'r_00000001',
      run: 'run_00000001',
      conversation: 'c_aaaa0001',
      at: '2026-11-29T10:00:01.000Z',
      phantom: '1.6.3',
      sensitivity: 'balanced',
      tiers: TIERS,
      decision: { picked: 'standard', reason: 'router:fall_open' },
      request: { model: 'phantom', messages: [{ role: 'user', content: 'task 1' }] },
      answer: { account: 'zai', model: 'glm-5.4', status: 200, outcome: 'ok', text: 'ok', reasoning: null, tool_calls: [], finish_reason: 'stop', usage: null, ms: { decide: 2, first_byte: 100, total: 300 } },
    });
    for (const file of readdirSync(folder)) expect(statSync(path.join(folder, file)).mode & 0o777).toBe(0o600);
    for (const dir of [folder, path.dirname(folder), stateDir(env)]) expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('an answer that is not a chat completion (an error body, or nothing readable) is kept as it came, in raw', async () => {
    const env = tenv();
    const log = traceLog({ env, warn: () => {} });
    log.write(input('2026-11-30', 1, '{"error":{"message":"slow down"}}'));
    log.write(input('2026-11-30', 2, ''));
    await log.idle();
    const [error, empty] = linesOf(path.join(tracesFolder(env), '2026-11-30.run_00000001.jsonl'));
    expect(error.answer).toMatchObject({ text: null, tool_calls: [], raw: '{"error":{"message":"slow down"}}' });
    expect(empty.answer).toMatchObject({ text: null, tool_calls: [] });
    expect(empty.answer).not.toHaveProperty('raw');
  });
});

const sse = (...chunks: object[]) => chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
const delta = (d: object, finish: string | null = null) => ({ choices: [{ index: 0, delta: d, finish_reason: finish }] });

async function answerFor(received: TraceInput['received']): Promise<Record<string, unknown>> {
  const env = tenv();
  const log = traceLog({ env, warn: () => {} });
  log.write({ ...input('2026-11-30'), received });
  await log.idle();
  return linesOf(path.join(tracesFolder(env), '2026-11-30.run_00000001.jsonl'))[0].answer;
}

describe('local/traces: the answer as the agent received it', () => {
  it("joins each streamed tool call's pieces by index, whatever order they come in", async () => {
    const answer = await answerFor({
      sse: true,
      text: sse(
        delta({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"pa' } }] }),
        delta({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'bash', arguments: '{"cm' } }] }),
        delta({ tool_calls: [{ index: 1, function: { arguments: 'd":"ls"}' } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] }),
        delta({}, 'tool_calls'),
      ),
    });
    expect(answer.tool_calls).toEqual([
      { id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } },
      { id: 'call_b', type: 'function', function: { name: 'bash', arguments: '{"cmd":"ls"}' } },
    ]);
  });

  it('a streamed tool call that starts at index 1 is the only call, with no empty slot before it', async () => {
    const answer = await answerFor({
      sse: true,
      text: sse(delta({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'bash', arguments: '{}' } }] }), delta({}, 'tool_calls')),
    });
    expect(answer.tool_calls).toEqual([{ id: 'call_b', type: 'function', function: { name: 'bash', arguments: '{}' } }]);
  });

  it('parallel streamed tool calls without an index stay apart by id, and a piece with neither goes to the call before it', async () => {
    const answer = await answerFor({
      sse: true,
      text: sse(
        delta({ tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":' } }] }),
        delta({ tool_calls: [{ function: { arguments: '"a"}' } }] }),
        delta({ tool_calls: [{ id: 'call_b', type: 'function', function: { name: 'read', arguments: '{"path":"b"}' } }] }),
        delta({}, 'tool_calls'),
      ),
    });
    expect(answer.tool_calls).toEqual([
      { id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } },
      { id: 'call_b', type: 'function', function: { name: 'read', arguments: '{"path":"b"}' } },
    ]);
  });

  it('keeps reasoning sent as `reasoning`, and as `reasoning` beside an empty `reasoning_content`, streamed or whole', async () => {
    const streamed = await answerFor({
      sse: true,
      text: sse(delta({ reasoning: 'Think ' }), delta({ reasoning_content: '', reasoning: 'twice.' }), delta({ content: 'Done.' }, 'stop')),
    });
    expect(streamed).toMatchObject({ reasoning: 'Think twice.', text: 'Done.', finish_reason: 'stop' });
    const whole = await answerFor({
      sse: false,
      text: JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Done.', reasoning_content: '', reasoning: 'Think twice.' }, finish_reason: 'stop' }] }),
    });
    expect(whole).toMatchObject({ reasoning: 'Think twice.', text: 'Done.' });
    const plain = await answerFor({ sse: false, text: JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Done.', reasoning: 'Once.' }, finish_reason: 'stop' }] }) });
    expect(plain.reasoning).toBe('Once.');
  });

  it("a whole answer whose content is a list of parts keeps the parts' text", async () => {
    const answer = await answerFor({
      sse: false,
      text: JSON.stringify({ choices: [{ message: { role: 'assistant', content: [{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'there.' }] }, finish_reason: 'stop' }] }),
    });
    expect(answer).toMatchObject({ text: 'Hello there.', finish_reason: 'stop' });
    expect(answer).not.toHaveProperty('raw');
  });

  it('an error inside a stream is kept: the stream as it came goes in raw, beside the text that arrived', async () => {
    const text = sse(delta({ content: 'Hel' }), { error: { message: 'The model is overloaded.', type: 'server_error' } });
    const answer = await answerFor({ sse: true, text });
    expect(answer).toMatchObject({ text: 'Hel', finish_reason: null, raw: text });
  });

  it('a stream that stops before a finish reason keeps what arrived in raw', async () => {
    const text = `data: ${JSON.stringify(delta({ content: 'Hel' }))}\n\n`;
    const answer = await answerFor({ sse: true, text });
    expect(answer).toMatchObject({ text: 'Hel', finish_reason: null, raw: text });
  });

  it('a finished answer keeps no raw', async () => {
    const answer = await answerFor({ sse: true, text: sse(delta({ content: 'Hi.' }, 'stop')) });
    expect(answer).toMatchObject({ text: 'Hi.', finish_reason: 'stop' });
    expect(answer).not.toHaveProperty('raw');
  });

  it('masks a key-shaped word in raw, such as an account error repeating the key, and never in the answer itself', async () => {
    // Built in two parts so the secret scan doesn't take this placeholder for a key.
    const key = 'sk-proj-' + 'planted0placeholder0trace9';
    const error = await answerFor({ sse: false, text: JSON.stringify({ error: { message: `Incorrect API key provided: ${key} (check it)` } }) });
    expect(error.raw).toBe(JSON.stringify({ error: { message: 'Incorrect API key provided: sk-p**** (check it)' } }));
    const answer = await answerFor({ sse: false, text: JSON.stringify({ choices: [{ message: { role: 'assistant', content: `Set it to ${key}.` }, finish_reason: 'stop' }] }) });
    expect(answer.text).toBe(`Set it to ${key}.`);
  });
});

describe('local/traces: runs saving at once, the cap and failed writes', () => {
  it('two phantom pi runs saving large traces at once each keep every line whole', async () => {
    const env = tenv();
    // Over 512 KiB: Node writes a longer line in pieces, and two writers to one file mix their pieces.
    const big = (n: number, run: string): TraceInput => ({ ...input('2026-11-30', n, undefined, run), request: { model: 'phantom', messages: [{ role: 'user', content: `${run} `.repeat(150_000) }] } });
    const a = traceLog({ env, warn: () => {} });
    const b = traceLog({ env, warn: () => {} });
    for (const n of [1, 2, 3]) {
      a.write(big(n, 'run_aaaa0001'));
      b.write(big(n, 'run_bbbb0002'));
    }
    await Promise.all([a.idle(), b.idle()]);
    const read: string[] = [];
    for await (const trace of readTraces(env, null)) read.push(`${trace.run} ${trace.id}`);
    expect(read.sort()).toEqual(['run_aaaa0001 r_00000001', 'run_aaaa0001 r_00000002', 'run_aaaa0001 r_00000003', 'run_bbbb0002 r_00000001', 'run_bbbb0002 r_00000002', 'run_bbbb0002 r_00000003']);
  });

  it('past the cap, deletes the oldest files of other runs and warns once', async () => {
    const env = tenv();
    const one = JSON.stringify(input('2026-11-27')).length;
    const earlier = traceLog({ env, warn: () => {} });
    for (const day of ['2026-11-27', '2026-11-28', '2026-11-29']) earlier.write(input(day, 1, undefined, 'run_aaaa0001'));
    await earlier.idle();
    const warnings: string[] = [];
    const log = traceLog({ env, warn: (line) => warnings.push(line), capBytes: one * 3 });
    for (const n of [1, 2]) log.write(input('2026-11-30', n, undefined, 'run_bbbb0002'));
    await log.idle();
    expect(readdirSync(tracesFolder(env)).sort()).toEqual(['2026-11-29.run_aaaa0001.jsonl', '2026-11-30.run_bbbb0002.jsonl']);
    expect(warnings).toEqual([expect.stringMatching(/deleted the oldest/)]);
    expect(tracesSize(env).bytes).toBeLessThanOrEqual(one * 3);
  });

  it("never deletes the current run's files, however large", async () => {
    const env = tenv();
    const log = traceLog({ env, warn: () => {}, capBytes: 10 });
    log.write(input('2026-11-29', 1));
    log.write(input('2026-11-30', 2));
    log.write(input('2026-11-30', 3));
    await log.idle();
    expect(readdirSync(tracesFolder(env)).sort()).toEqual(['2026-11-29.run_00000001.jsonl', '2026-11-30.run_00000001.jsonl']);
  });

  it('two runs trimming at once: a file the other run deleted first is no problem', async () => {
    const env = tenv();
    const one = JSON.stringify(input('2026-11-27')).length;
    const earlier = traceLog({ env, warn: () => {} });
    for (const day of ['2026-11-25', '2026-11-26', '2026-11-27']) earlier.write(input(day, 1, undefined, 'run_aaaa0001'));
    await earlier.idle();
    const warnings: string[] = [];
    const a = traceLog({ env, warn: (line) => warnings.push(line), capBytes: one * 2 });
    const b = traceLog({ env, warn: (line) => warnings.push(line), capBytes: one * 2 });
    a.write(input('2026-11-30', 1, undefined, 'run_bbbb0002'));
    b.write(input('2026-11-30', 1, undefined, 'run_cccc0003'));
    await Promise.all([a.idle(), b.idle()]);
    expect(warnings.filter((w) => /could not save/.test(w))).toEqual([]);
    expect(readdirSync(tracesFolder(env)).sort()).toEqual(['2026-11-30.run_bbbb0002.jsonl', '2026-11-30.run_cccc0003.jsonl']);
  });

  it('a trace that cannot be written warns once and never throws', async () => {
    const env = tenv();
    mkdirSync(path.join(stateDir(env), 'local'), { recursive: true });
    writeFileSync(tracesFolder(env), 'a file where the folder goes');
    const warnings: string[] = [];
    const log = traceLog({ env, warn: (line) => warnings.push(line) });
    log.write(input('2026-11-30', 1));
    log.write(input('2026-11-30', 2));
    await log.idle();
    expect(warnings).toEqual([expect.stringMatching(/could not save a trace/)]);
  });
});

describe('local/traces: reading them back', () => {
  it('reads every trace in day order, skips lines of another kind, and counts lines that are cut off or not a whole trace', async () => {
    const env = tenv();
    const log = traceLog({ env, warn: () => {} });
    log.write(input('2026-11-30', 2));
    log.write(input('2026-11-28', 1));
    await log.idle();
    const file = path.join(tracesFolder(env), '2026-11-30.run_00000001.jsonl');
    const incomplete = { v: 1, id: 'r_00000003', run: 'run_00000001', at: '2026-11-30T11:00:00.000Z', sensitivity: 'balanced' };
    writeFileSync(file, readFileSync(file, 'utf8') + '{"v":1,"kind":"compare","id":"r_00000002"}\n' + JSON.stringify(incomplete) + '\n{"v":1,"id":"r_cut');
    writeFileSync(path.join(tracesFolder(env), 'notes.txt'), 'not a trace file');
    const all: string[] = [];
    let bad = 0;
    for await (const trace of readTraces(env, null, () => bad++)) all.push(trace.id);
    expect(all).toEqual(['r_00000001', 'r_00000002']);
    expect(bad).toBe(2);
  });

  it("from --since's day on: every trace of each run that reaches that day, its earlier days included", async () => {
    const env = tenv();
    const log = traceLog({ env, warn: () => {} });
    log.write(input('2026-11-27', 1, undefined, 'run_aaaa0001'));
    log.write(input('2026-11-28', 2, undefined, 'run_bbbb0002'));
    log.write(input('2026-11-30', 3, undefined, 'run_bbbb0002'));
    await log.idle();
    const read: string[] = [];
    for await (const trace of readTraces(env, new Date('2026-11-29T00:00:00.000Z'))) read.push(`${trace.run} ${trace.id}`);
    expect(read).toEqual(['run_bbbb0002 r_00000002', 'run_bbbb0002 r_00000003']);
  });

  it('reads a line longer than one read of the file, with characters cut between reads', async () => {
    const env = tenv();
    const log = traceLog({ env, warn: () => {} });
    const long = 'é🙂a'.repeat(60_000);
    log.write({ ...input('2026-11-30', 1), request: { model: 'phantom', messages: [{ role: 'user', content: long }] } });
    log.write(input('2026-11-30', 2));
    await log.idle();
    const read: unknown[] = [];
    for await (const trace of readTraces(env, null)) read.push((trace.request as { messages: { content: string }[] }).messages[0].content);
    expect(read).toEqual([long, 'task 2']);
  });

  it('reads a trace saved before PHANTOM\'s router replaced Switchyard with the new names', async () => {
    const env = tenv();
    const folder = tracesFolder(env);
    mkdirSync(folder, { recursive: true });
    const old = {
      v: 1, id: 'r_00000001', run: 'run_0ld00001', conversation: 'c_aaaa0001', at: '2026-11-29T10:00:00.000Z', phantom: '1.6.3',
      switchyard_sha: 'c365efe832822541024704aadf6a0d5c81cc0528', sensitivity: 'balanced', tiers: TIERS,
      decision: { picked: 'frontier', reason: 'switchyard:dimensions', switchyard: { tier: 'frontier', source: 'dimensions', confidence: 0.8, threshold: 0.5 } },
      request: { model: 'phantom', messages: [{ role: 'user', content: 'old task' }] },
      answer: { account: 'gw', model: 'anthropic/claude-sonnet-5.5', status: 200, outcome: 'ok', text: 'ok' },
    };
    const helper = { ...old, id: 'r_00000002', decision: { picked: 'standard', reason: 'helper', switchyard: null } };
    writeFileSync(path.join(folder, '2026-11-29.run_0ld00001.jsonl'), `${JSON.stringify(old)}\n${JSON.stringify(helper)}\n`);
    const read = [];
    for await (const trace of readTraces(env, null)) read.push(trace);
    expect(read.map((t) => ({ router_version: (t as typeof t & { router_version?: string }).router_version, decision: t.decision }))).toEqual([
      {
        router_version: 'c365efe832822541024704aadf6a0d5c81cc0528',
        decision: { picked: 'frontier', reason: 'router:dimensions', router: { tier: 'frontier', source: 'dimensions', confidence: 0.8, threshold: 0.5 } },
      },
      { router_version: 'c365efe832822541024704aadf6a0d5c81cc0528', decision: { picked: 'standard', reason: 'helper', router: null } },
    ]);
    expect(read[0]).not.toHaveProperty('switchyard_sha');
  });

  it('with no traces folder: nothing, and a size of zero', async () => {
    const env = tenv();
    for await (const trace of readTraces(env, null)) throw new Error(`unexpected ${trace.id}`);
    expect(tracesSize(env)).toEqual({ files: 0, bytes: 0 });
    expect(existsSync(tracesFolder(env))).toBe(false);
  });
});

const SYSTEM = { role: 'system', content: 'You are a coding assistant running inside pi. '.repeat(100) };
const TOOLS = ['read', 'bash', 'edit', 'write'].map((name) => ({ type: 'function', function: { name, description: `${name} a file. `.repeat(20), parameters: { type: 'object' } } }));

function chat(requests: number, typed = 'Fix the build', tag = 'a'): unknown[][] {
  const messages: unknown[] = [SYSTEM, { role: 'user', content: typed }];
  const all = [structuredClone(messages)];
  for (let k = 1; k < requests; k++) {
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id: `call_${tag}${k}`, type: 'function', function: { name: 'read', arguments: `{"path":"src/${tag}${k}.ts"}` } }] });
    messages.push({ role: 'tool', tool_call_id: `call_${tag}${k}`, content: `export const line${k} = ${k};\n`.repeat(120) });
    all.push(structuredClone(messages));
  }
  return all;
}

const request = (n: number, messages: unknown[], run = 'run_00000001', start = '2026-11-30T10:00:00.000Z'): TraceInput => {
  const at = new Date(Date.parse(start) + n * 1000).toISOString();
  const base = input(at.slice(0, 10), 1, undefined, run);
  return { ...base, record: { ...base.record, id: `r_${n.toString(16).padStart(8, '0')}`, at }, request: { model: 'phantom', stream: true, tools: TOOLS, messages } };
};

const wholeLine = (sent: TraceInput) => ({
  v: 1,
  id: sent.record.id,
  run: sent.record.run,
  conversation: sent.record.conversation,
  at: sent.record.at,
  phantom: '1.6.3',
  sensitivity: 'balanced',
  tiers: TIERS,
  decision: { picked: 'standard', reason: 'router:fall_open' },
  request: sent.request,
  answer: { account: 'zai', model: 'glm-5.4', status: 200, outcome: 'ok', text: 'ok', reasoning: null, tool_calls: [], finish_reason: 'stop', usage: null, ms: { decide: 2, first_byte: 100, total: 300 } },
});

async function readAll(env: ReturnType<typeof tenv>): Promise<{ traces: Record<string, unknown>[]; bad: number }> {
  const traces: Record<string, unknown>[] = [];
  let bad = 0;
  for await (const trace of readTraces(env, null, () => bad++)) traces.push(trace);
  return { traces, bad };
}

const withoutVersion = ({ v: _v, ...rest }: Record<string, unknown>) => rest;

describe('local/traces: a chat saves each message once', () => {
  it('reads back every request exactly as a whole (version 1) line holds it, while the file stays a fraction of the size', async () => {
    const main = chat(12);
    const helper = chat(2, 'Summarise the diff', 'h');
    const compacted = [SYSTEM, { role: 'user', content: 'Summary of the chat so far.' }, { role: 'user', content: 'Go on.' }];
    const sends = [...main.slice(0, 6), helper[0], main[6], helper[1], main[6], ...main.slice(7), compacted, [...compacted, { role: 'assistant', content: 'Done.' }, { role: 'user', content: 'Thanks.' }]];
    const inputs = sends.map((messages, i) => request(i + 1, messages));

    const oldEnv = tenv();
    mkdirSync(tracesFolder(oldEnv), { recursive: true });
    writeFileSync(path.join(tracesFolder(oldEnv), '2026-11-30.run_00000001.jsonl'), inputs.map((sent) => JSON.stringify(wholeLine(sent)) + '\n').join(''));
    const newEnv = tenv();
    const log = traceLog({ env: newEnv, warn: () => {} });
    for (const sent of inputs) log.write(sent);
    await log.idle();

    const old = await readAll(oldEnv);
    const now = await readAll(newEnv);
    expect(old.bad).toBe(0);
    expect(now.bad).toBe(0);
    expect(old.traces).toEqual(inputs.map(wholeLine));
    expect(now.traces.map(withoutVersion)).toEqual(old.traces.map(withoutVersion));
    expect(tracesSize(newEnv).bytes).toBeLessThan(tracesSize(oldEnv).bytes / 3);
  });

  it('a request that rewrote earlier messages (a compaction, or /clear) is saved whole, and the next request builds on it', async () => {
    const env = tenv();
    const before = chat(3);
    const compacted = [SYSTEM, { role: 'user', content: 'Summary of the chat so far.' }];
    const after = [...compacted, { role: 'assistant', content: 'Go on?' }, { role: 'user', content: 'Yes.' }];
    const log = traceLog({ env, warn: () => {} });
    [...before, compacted, after].forEach((messages, i) => log.write(request(i + 1, messages)));
    await log.idle();
    const saved = linesOf(path.join(tracesFolder(env), '2026-11-30.run_00000001.jsonl'));
    expect(saved[3].request.messages).toEqual(compacted);
    expect(saved[4].request.messages).toEqual(after.slice(2));
    expect((await readAll(env)).traces.map((t) => (t.request as { messages: unknown }).messages)).toEqual([...before, compacted, after]);
  });

  it("a chat that runs past midnight starts the new day's file whole, so deleting the older file loses none of the newer one", async () => {
    const env = tenv();
    const sends = chat(6);
    const afterMidnight = sends.slice(2);
    const log = traceLog({ env, warn: () => {} });
    sends.forEach((messages, i) => log.write(request(i + 1, messages, 'run_00000001', '2026-11-29T23:59:57.000Z')));
    await log.idle();
    expect(readdirSync(tracesFolder(env)).sort()).toEqual(['2026-11-29.run_00000001.jsonl', '2026-11-30.run_00000001.jsonl']);
    unlinkSync(path.join(tracesFolder(env), '2026-11-29.run_00000001.jsonl'));
    const { traces, bad } = await readAll(env);
    expect(bad).toBe(0);
    expect(traces.map((t) => (t.request as { messages: unknown }).messages)).toEqual(afterMidnight);
  });

  it('a crash mid-write loses only the line it cut off: the lines before it read whole', async () => {
    const env = tenv();
    const sends = chat(4);
    const log = traceLog({ env, warn: () => {} });
    sends.forEach((messages, i) => log.write(request(i + 1, messages)));
    await log.idle();
    const file = path.join(tracesFolder(env), '2026-11-30.run_00000001.jsonl');
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text.slice(0, text.length - 200));
    const { traces, bad } = await readAll(env);
    expect(bad).toBe(1);
    expect(traces.map((t) => (t.request as { messages: unknown }).messages)).toEqual(sends.slice(0, 3));
  });

  it('a line whose earlier line is gone (taken out by hand) is passed over and counted, like any line that is not a whole trace', async () => {
    const env = tenv();
    const log = traceLog({ env, warn: () => {} });
    chat(3).forEach((messages, i) => log.write(request(i + 1, messages)));
    await log.idle();
    const file = path.join(tracesFolder(env), '2026-11-30.run_00000001.jsonl');
    const [first, , third] = readFileSync(file, 'utf8').trim().split('\n');
    writeFileSync(file, `${first}\n${third}\n`);
    const { traces, bad } = await readAll(env);
    expect(traces.map((t) => t.id)).toEqual(['r_00000001']);
    expect(bad).toBe(1);
  });
});

const messagesOf = (traces: Record<string, unknown>[]) => traces.map((t) => (t.request as { messages: unknown }).messages);

describe('local/traces: saved lines never read back as another request', () => {
  it("another run's 2 GB cleanup deletes this run's file mid-chat: the lines this run writes after it read back whole", async () => {
    const env = tenv();
    const [beforeCleanup1, beforeCleanup2, ...afterCleanup] = chat(4);
    const cap = 20_000;
    const thisRun = traceLog({ env, warn: () => {}, capBytes: cap });
    thisRun.write(request(1, beforeCleanup1));
    thisRun.write(request(2, beforeCleanup2));
    await thisRun.idle();
    const otherRun = traceLog({ env, warn: () => {}, capBytes: cap });
    otherRun.write(request(3, [SYSTEM, { role: 'user', content: 'x'.repeat(cap) }], 'run_00000002'));
    await otherRun.idle();
    expect(readdirSync(tracesFolder(env))).toEqual(['2026-11-30.run_00000002.jsonl']);

    thisRun.write(request(4, afterCleanup[0]));
    thisRun.write(request(5, afterCleanup[1]));
    await thisRun.idle();
    const { traces, bad } = await readAll(env);
    expect(bad).toBe(0);
    expect(traces.filter((t) => t.run === 'run_00000001').map((t) => (t.request as { messages: unknown }).messages)).toEqual(afterCleanup);
  });

  it('two requests of one file that drew the same id each read back as sent, and so does a later request of either chat', async () => {
    const env = tenv();
    const chatA = chat(2, 'Fix the build', 'a');
    const chatB = chat(2, 'Write the docs', 'b');
    const sameId = request(2, chatB[0]);
    sameId.record = { ...sameId.record, id: 'r_00000001' };
    const log = traceLog({ env, warn: () => {} });
    log.write(request(1, chatA[0]));
    log.write(sameId);
    log.write(request(3, chatA[1]));
    log.write(request(4, chatB[1]));
    await log.idle();
    const { traces, bad } = await readAll(env);
    expect(bad).toBe(0);
    expect(messagesOf(traces)).toEqual([chatA[0], chatB[0], chatA[1], chatB[1]]);
  });

  it('a line that points at an id two earlier lines share is counted bad, never rebuilt from the wrong one', async () => {
    const env = tenv();
    const chatA = chat(2, 'Fix the build', 'a');
    const otherChat = [SYSTEM, { role: 'user', content: 'Write the docs' }];
    const log = traceLog({ env, warn: () => {} });
    log.write(request(1, chatA[0]));
    log.write(request(3, chatA[1]));
    await log.idle();
    const file = path.join(tracesFolder(env), '2026-11-30.run_00000001.jsonl');
    const [first, third] = readFileSync(file, 'utf8').trim().split('\n');
    const sameId = JSON.stringify({ ...wholeLine(request(2, otherChat)), v: 2, id: 'r_00000001' });
    writeFileSync(file, `${first}\n${sameId}\n${third}\n`);
    const { traces, bad } = await readAll(env);
    expect(messagesOf(traces)).toEqual([chatA[0], otherChat]);
    expect(bad).toBe(1);
  });

  it('random chats with retries, edits, cut-backs, odd bodies and a second day all read back exactly as sent', async () => {
    const env = tenv();
    const log = traceLog({ env, warn: () => {} });
    let seed = 7;
    const random = (below: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % below);
    const chats: unknown[][] = [[], [], []];
    const sent: { id: string; request: unknown }[] = [];
    for (let i = 1; i <= 400; i++) {
      const c = random(3);
      const change = random(10);
      if (change === 0) chats[c] = [{ role: 'system', content: 's' }];
      else if (change === 1 && chats[c].length > 2) chats[c] = chats[c].slice(0, random(chats[c].length));
      else if (change === 2 && chats[c].length) chats[c][random(chats[c].length)] = { role: 'user', content: `edit ${i}` };
      else if (change !== 3) chats[c] = [...chats[c], { role: random(2) ? 'user' : 'tool', content: random(4) ? `m${random(5)}` : { n: random(3), u: ' é' } }];
      const body = random(30) === 0 ? { model: 'phantom', messages: 'not a list' } : random(30) === 0 ? { model: 'phantom' } : { model: 'phantom', temperature: random(2), messages: structuredClone(chats[c]) };
      const sending = request(i, [], 'run_00000001', random(20) === 0 ? '2026-11-29T10:00:00.000Z' : '2026-11-30T10:00:00.000Z');
      sending.request = body;
      sent.push({ id: sending.record.id, request: structuredClone(body) });
      log.write(sending);
    }
    await log.idle();
    const { traces, bad } = await readAll(env);
    expect(bad).toBe(0);
    expect(new Map(traces.map((t) => [t.id, t.request]))).toEqual(new Map(sent.map((s) => [s.id, s.request])));
  });
});
