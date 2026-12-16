import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync, statSync } from 'node:fs';
import { tenv, cleanDirs, cli } from '../helpers/env.ts';
import { BASE, calls, json, stubFetch } from '../helpers/fetch.ts';
import { STARTER } from '../helpers/fixtures.ts';
import { writeLocalConfig } from '../../src/local/config.mts';
import { PHANTOM_AI, phantomRouterNamed } from '../../src/local/accounts.mts';
import { redactSecrets, REDACTED } from '../../src/local/redact.mts';
import {
  doNotTrack,
  forgetSharingStarted,
  improveAiModelSaved,
  improveAiModelText,
  readSharingStartedAt,
  recordSharingStarted,
  sharingStartedPath,
} from '../../src/local/improve-ai-model.mts';
import {
  MOST_TRACES_PER_UPLOAD,
  MOST_UPLOAD_BODY_BYTES,
  MOST_WAITING_TRACES,
  secretValuesToScrub,
  shareableTraceCheck,
  traceUploader,
  UPLOAD_TIMING,
  type UploadTiming,
} from '../../src/local/trace-upload.mts';
import { tracesFolder, type TraceLine } from '../../src/local/traces.mts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  cleanDirs();
  vi.useRealTimers();
});

const SHARING_STARTED = new Date('2026-12-01T00:00:00.000Z');

function traceWith(overrides: Partial<TraceLine> = {}, answerOverrides: Partial<TraceLine['answer']> = {}): TraceLine {
  return {
    v: 2,
    id: 'trace-1',
    run: 'run_00000001',
    conversation: null,
    at: '2026-12-16T09:30:00.000Z',
    phantom: '1.12.0',
    sensitivity: 'balanced',
    tiers: { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'phantom', model: 'phantom' } },
    decision: { picked: 'standard', reason: 'router:auto' },
    request: { messages: [{ role: 'user', content: 'Fix the build.' }] },
    answer: {
      account: 'phantom',
      model: 'phantom',
      status: 200,
      outcome: 'ok',
      text: 'Done.',
      reasoning: null,
      tool_calls: [],
      finish_reason: 'stop',
      usage: null,
      ms: { decide: 1, first_byte: 10, total: 20 },
      ...answerOverrides,
    },
    ...overrides,
  };
}

const FAST: UploadTiming = { waitBeforeUploadMs: 0, firstRetryMs: 1, longestRetryMs: 5, flushOnCloseMs: 1000 };

const uploaderWith = (env: ReturnType<typeof tenv>, sent: string[], options: { shareable?: (trace: TraceLine) => Promise<boolean>; timing?: UploadTiming; secretValues?: string[] } = {}) =>
  traceUploader({
    env,
    phantomKey: 'sk-phantom-upload-test',
    secretValues: options.secretValues ?? ['secret-in-trace'],
    shareable: options.shareable ?? (async () => true),
    warn: (line) => sent.push(line),
    timing: options.timing ?? FAST,
  });

describe('redactSecrets', () => {
  it('replaces every exact secret value and common token pattern in strings and keys, and never changes its input', () => {
    const exact = 'exact-secret-value-123';
    const original = {
      request: {
        messages: [{ role: 'user', content: `use ${exact} and sk-ant-abcdefgh12345678 and ghp_${'a'.repeat(20)} and Bearer abc123def456ghi789 and https://user:pass@example.com and MY_SECRET=abc123` }],
      },
      answer: { account: 'phantom', model: 'phantom', text: `AKIA${'A'.repeat(16)} AIza${'b'.repeat(35)} -----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----` },
      [exact]: 'a key',
    };
    const redacted = redactSecrets(original, [exact, 'short', '']);
    expect(redacted).not.toBe(original);
    const text = JSON.stringify(redacted);
    for (const leaked of [exact, 'sk-ant-abcdefgh12345678', `ghp_${'a'.repeat(20)}`, 'abc123def456ghi789', 'user:pass@', 'abc123', `AKIA${'A'.repeat(16)}`, `AIza${'b'.repeat(35)}`, 'MIIE']) {
      expect(text).not.toContain(leaked);
    }
    expect(text).toContain(REDACTED);
    expect(original.request.messages[0].content).toContain(exact);
    expect(JSON.parse(text)).toHaveProperty(REDACTED, 'a key');
  });

  it('leaves an exact value shorter than 8 characters alone, since replacing it would hit ordinary text', () => {
    expect(redactSecrets({ text: 'abc abcdef' }, ['abc'])).toEqual({ text: 'abc abcdef' });
  });

  it('removes both halves of a URL userinfo and keeps the address', () => {
    expect(redactSecrets({ url: 'https://user:pass@example.com/x' }, [])).toEqual({ url: `https://${REDACTED}@example.com/x` });
  });

  it('removes a Bearer token that holds no digit', () => {
    expect(redactSecrets({ header: 'Authorization: Bearer abcdefghijklmnopqrstuvwx' }, [])).toEqual({ header: `Authorization: Bearer ${REDACTED}` });
  });
});

describe('doNotTrack, Improve AI model saved, and the sharing moment', () => {
  it('DO_NOT_TRACK stops sharing for any value but empty or 0', () => {
    expect(doNotTrack({ DO_NOT_TRACK: '1' })).toBe(true);
    expect(doNotTrack({ DO_NOT_TRACK: 'yes' })).toBe(true);
    expect(doNotTrack({ DO_NOT_TRACK: '0' })).toBe(false);
    expect(doNotTrack({ DO_NOT_TRACK: '' })).toBe(false);
    expect(doNotTrack({})).toBe(false);
  });

  it('reads whether Improve AI model is saved, and ignores a retired traces or telemetry field', () => {
    const env = tenv();
    expect(improveAiModelSaved(env)).toBe(false);
    writeLocalConfig(env, { ...STARTER, improveAiModel: true });
    expect(improveAiModelSaved(env)).toBe(true);
    writeLocalConfig(env, STARTER);
    expect(improveAiModelSaved(env)).toBe(false);
  });

  it('records the moment sharing started in a private file, reads it back, and forgets it', () => {
    const env = tenv();
    expect(readSharingStartedAt(env)).toBeNull();
    recordSharingStarted(env, SHARING_STARTED);
    expect(readSharingStartedAt(env)).toBe(SHARING_STARTED.getTime());
    expect(statSync(sharingStartedPath(env)).mode & 0o777).toBe(0o600);
    forgetSharingStarted(env);
    expect(readSharingStartedAt(env)).toBeNull();
  });

  it('records the moment when the flag turns it on, and removes it when the flag turns it off', async () => {
    const env = tenv({ PHANTOM_API_KEY: 'sk-phantom-planted-improve-ai-model' });
    expect(readSharingStartedAt(env)).toBeNull();
    expect((await cli(['settings', '--improve-ai-model', 'on', '--json'], env)).code).toBe(0);
    expect(readSharingStartedAt(env)).not.toBeNull();
    expect((await cli(['settings', '--improve-ai-model', 'off', '--json'], env)).code).toBe(0);
    expect(readSharingStartedAt(env)).toBeNull();
  });

  it('describes what is shared, for how long, and how to turn it off and delete it', () => {
    const on = improveAiModelText(true, tracesFolder(tenv()));
    for (const phrase of ['full prompt', 'phantom:zdr', '90 days', 'phantom settings --improve-ai-model off', 'phantom settings shared-traces delete', 'DO_NOT_TRACK=1']) {
      expect(on).toContain(phrase);
    }
    const off = improveAiModelText(false, '/tmp/traces');
    expect(off).toContain('shares nothing');
    expect(off).toContain('90 days');
    expect(off).toContain('/tmp/traces');
  });
});

describe('phantom settings shared-traces delete', () => {
  it('deletes with the Phantom key and prints how many traces it deleted', async () => {
    const env = tenv({ PHANTOM_API_KEY: 'sk-phantom-planted-improve-ai-model' });
    const mock = stubFetch(() => json({ deleted_trace_count: 3 }));
    const r = await cli(['settings', 'shared-traces', 'delete', '--json'], env);
    expect(r.code, r.err).toBe(0);
    expect(r.json()).toMatchObject({ deleted_trace_count: 3, improve_ai_model: false });
    expect(calls(mock)).toEqual([
      { url: `${BASE}/improve-ai-model/traces`, method: 'DELETE', headers: { Authorization: 'Bearer sk-phantom-planted-improve-ai-model' }, body: undefined },
    ]);
  });

  it('refuses without a Phantom sign-in or an argument it does not know', async () => {
    const withoutKey = await cli(['settings', 'shared-traces', 'delete'], tenv());
    expect(withoutKey.error().code).toBe('phantom_key_missing');
    const wrongArgument = await cli(['settings', 'shared-traces', 'erase'], tenv({ PHANTOM_API_KEY: 'sk-phantom-planted' }));
    expect(wrongArgument.error().code).toBe('config_usage');
  });

  it('says when Phantom AI answers in an unexpected shape', async () => {
    const env = tenv({ PHANTOM_API_KEY: 'sk-phantom-planted-improve-ai-model' });
    stubFetch(() => json({ ok: true }));
    const r = await cli(['settings', 'shared-traces', 'delete'], env);
    expect(r.error().code).toBe('unexpected_answer');
  });
});

describe('secretValuesToScrub', () => {
  it('gathers the relay token, resolved account keys, the Phantom key, saved account keys and secret-looking environment variables', () => {
    const env = tenv({ AI_GATEWAY_API_KEY: 'gateway-key-placeholder', PHANTOM_API_KEY: 'sk-phantom-test', SOME_API_TOKEN: 'token-placeholder', PUBLIC_VALUE: 'plain' });
    writeLocalConfig(env, STARTER);
    const values = secretValuesToScrub(env, STARTER, { zai: 'zai-key-placeholder' }, 'relay-token-placeholder');
    for (const secret of ['relay-token-placeholder', 'zai-key-placeholder', 'sk-phantom-test', 'gateway-key-placeholder', 'token-placeholder']) expect(values).toContain(secret);
    expect(values).not.toContain('plain');
  });
});

describe('shareableTraceCheck', () => {
  const accounts = {
    phantom: { provider: PHANTOM_AI.provider, signIn: { plan: 'phantom' as const } },
    zai: { provider: 'zai-coding-plan', signIn: { from: 'env' as const, name: 'ZAI_API_KEY' } },
  };

  it('never shares phantom:zdr, a ZDR Phantom AI model, or a Phantom AI model it cannot check, and shares other accounts', async () => {
    const check = shareableTraceCheck(accounts, async () => [
      { id: 'plain-model', zdr: false } as never,
      { id: 'zdr-model', zdr: true } as never,
    ]);
    expect(await check(traceWith())).toBe(true);
    expect(await check(traceWith({}, { model: phantomRouterNamed('phantom:zdr') }))).toBe(false);
    expect(await check(traceWith({}, { model: 'zdr-model' }))).toBe(false);
    expect(await check(traceWith({}, { model: 'not-listed' }))).toBe(false);
    expect(await check(traceWith({}, { account: 'zai', model: 'glm-5.4' }))).toBe(true);
    expect(await check(traceWith({}, { account: 'gone', model: 'anything' }))).toBe(false);
  });

  it('shares a Phantom AI router without the model list, and shares nothing else Phantom AI when the list cannot be read', async () => {
    let reads = 0;
    const check = shareableTraceCheck(accounts, async () => {
      reads += 1;
      return null;
    });
    expect(await check(traceWith())).toBe(true);
    expect(reads).toBe(0);
    expect(await check(traceWith({}, { model: 'some-model' }))).toBe(false);
    expect(reads).toBe(1);
  });
});

describe('the trace uploader', () => {
  it('uploads saved traces in the background with secrets removed, and never mutates them', async () => {
    const env = tenv();
    recordSharingStarted(env, SHARING_STARTED);
    const mock = stubFetch(() => json({ stored_trace_count: 1 }));
    const warnings: string[] = [];
    const uploader = uploaderWith(env, warnings, { secretValues: ['secret-in-trace'] });
    const trace = traceWith({ request: { messages: [{ role: 'user', content: 'use secret-in-trace and sk-ant-abcdefgh12345678' }] } });
    uploader.add(trace);
    await uploader.close();
    const [call] = calls(mock);
    expect(call.url).toBe(`${BASE}/improve-ai-model/traces`);
    expect(call.method).toBe('POST');
    expect(call.headers.authorization).toBe('Bearer sk-phantom-upload-test');
    expect(call.body).toMatchObject({ cli_version: expect.any(String) });
    const uploaded = JSON.stringify(call.body);
    expect(uploaded).not.toContain('secret-in-trace');
    expect(uploaded).not.toContain('sk-ant-abcdefgh12345678');
    expect(uploaded).toContain(REDACTED);
    expect((trace.request as { messages: { content: string }[] }).messages[0].content).toContain('secret-in-trace');
    expect(warnings).toEqual([]);
  });

  it('never sends a trace from before Improve AI model was turned on, or anything when it is off', async () => {
    const env = tenv();
    const mock = stubFetch(() => json({ stored_trace_count: 1 }));
    const off = uploaderWith(env, []);
    off.add(traceWith());
    await off.close();
    expect(mock).not.toHaveBeenCalled();

    recordSharingStarted(env, SHARING_STARTED);
    const before = uploaderWith(env, []);
    before.add(traceWith({ at: '2026-11-30T23:59:59.000Z' }));
    await before.close();
    expect(mock).not.toHaveBeenCalled();
  });

  it('skips a trace the shareable check refuses', async () => {
    const env = tenv();
    recordSharingStarted(env, SHARING_STARTED);
    const mock = stubFetch(() => json({ stored_trace_count: 0 }));
    const uploader = uploaderWith(env, [], { shareable: async () => false });
    uploader.add(traceWith());
    await uploader.close();
    expect(mock).not.toHaveBeenCalled();
  });

  it('sends at most 50 traces, and skips one too big for any body', async () => {
    const env = tenv();
    recordSharingStarted(env, SHARING_STARTED);
    const mock = stubFetch(() => json({ stored_trace_count: MOST_TRACES_PER_UPLOAD }));
    const uploader = uploaderWith(env, []);
    for (let index = 0; index < MOST_TRACES_PER_UPLOAD + 1; index += 1) uploader.add(traceWith({ id: `trace-${index}` }));
    uploader.add(traceWith({ id: 'too-big', request: { padding: 'x'.repeat(MOST_UPLOAD_BODY_BYTES) } }));
    await uploader.close();
    const sentBodies = calls(mock).map((call) => call.body.traces.length);
    expect(sentBodies).toEqual([MOST_TRACES_PER_UPLOAD, 1]);
  });

  it('tries later after a 5xx, waiting longer each time, and warns only when it gives up', async () => {
    const env = tenv();
    recordSharingStarted(env, SHARING_STARTED);
    let responses = 0;
    const mock = stubFetch(() => {
      responses += 1;
      return responses === 1 ? json({ error: 'busy' }, 503) : json({ stored_trace_count: 1 });
    });
    const warnings: string[] = [];
    const uploader = uploaderWith(env, warnings);
    uploader.add(traceWith());
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(2));
    await uploader.close();
    expect(warnings).toEqual([]);
  });

  it('sends a refused batch one trace at a time, and drops the trace Phantom AI keeps refusing', async () => {
    const env = tenv();
    recordSharingStarted(env, SHARING_STARTED);
    const sizes: number[] = [];
    const mock = stubFetch((_url, init) => {
      const body = JSON.parse(String(init.body));
      sizes.push(body.traces.length);
      if (body.traces.length > 1) return json({ error: 'too big' }, 413);
      return json({ stored_trace_count: 1 }, body.traces[0].id === 'kept' ? 200 : 413);
    });
    const uploader = uploaderWith(env, []);
    uploader.add(traceWith({ id: 'kept' }));
    uploader.add(traceWith({ id: 'refused' }));
    await vi.waitFor(() => expect(sizes).toEqual([2, 1, 1]));
    await uploader.close();
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it('stops for the run on 401 or another refusal, and says so once', async () => {
    const env = tenv();
    recordSharingStarted(env, SHARING_STARTED);
    const mock = stubFetch(() => json({ error: 'invalid_key' }, 401));
    const warnings: string[] = [];
    const uploader = uploaderWith(env, warnings);
    uploader.add(traceWith({ id: 'one' }));
    uploader.add(traceWith({ id: 'two' }));
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(1));
    await uploader.close();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/refused the Phantom key/);
  });

  it('drops the oldest waiting traces past its memory budget, with one warning', async () => {
    const env = tenv();
    recordSharingStarted(env, SHARING_STARTED);
    const mock = stubFetch(() => json({ stored_trace_count: MOST_TRACES_PER_UPLOAD }));
    const warnings: string[] = [];
    const uploader = uploaderWith(env, warnings);
    for (let index = 0; index < MOST_WAITING_TRACES + 3; index += 1) uploader.add(traceWith({ id: `trace-${index}` }));
    await uploader.close();
    const sent = calls(mock).flatMap((call) => call.body.traces as { id: string }[]);
    expect(sent).toHaveLength(MOST_WAITING_TRACES);
    expect(sent[0].id).toBe('trace-3');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/dropped the oldest/);
  });

  it('exposes the timing it uses, with a 3 second flush on close', () => {
    expect(UPLOAD_TIMING.flushOnCloseMs).toBe(3_000);
    expect(UPLOAD_TIMING.waitBeforeUploadMs).toBeGreaterThan(0);
  });
});

describe('the trace log hands each saved trace to the uploader', () => {
  it('calls onWritten with the whole trace once the line is saved', async () => {
    const env = tenv();
    const written: TraceLine[] = [];
    const { traceLog } = await import('../../src/local/traces.mts');
    const log = traceLog({ env, warn: () => {}, onWritten: (trace) => written.push(trace) });
    log.write({
      record: {
        v: 2,
        at: '2026-12-16T09:30:00.000Z',
        id: 'r_1',
        run: 'run_00000001',
        phantom: '1.12.0',
        sensitivity: 'balanced',
        conversation: null,
        messages: 1,
        stream: false,
        picked: 'standard',
        reason: 'router:auto',
        account: 'zai',
        model: 'glm-5.4',
        status: 200,
        outcome: 'ok',
        ms: { decide: 1, first_byte: 10, total: 20 },
        tokens: { in: 1, out: 1 },
      } as never,
      tiers: STARTER.tiers,
      request: { messages: [{ role: 'user', content: 'hi' }] },
      received: { sse: false, text: 'hi' },
    });
    await log.idle();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ id: 'r_1', answer: { account: 'zai', model: 'glm-5.4' } });
    expect(readFileSync(tracesFolder(env) + '/' + '2026-12-16.run_00000001.jsonl', 'utf8')).toContain('"id":"r_1"');
  });
});
