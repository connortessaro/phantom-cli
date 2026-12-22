import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { tenv, cleanDirs, cli } from '../helpers/env.ts';
import { BASE, calls, json, stubFetch } from '../helpers/fetch.ts';
import { STARTER } from '../helpers/fixtures.ts';
import { localConfigPath, writeLocalConfig } from '../../src/local/config.mts';
import type { PhantomKeySource } from '../../src/agents/phantom-key.mts';
import { CLAIMS } from '../../src/core/claims.mts';
import { saveMadeKey } from '../helpers/old-keys.ts';
import { redactSecrets, REDACTED } from '../../src/local/redact.mts';
import {
  doNotTrack,
  forgetSharingStarted,
  improveAiModelAsk,
  improveAiModelSaved,
  improveAiModelText,
  readSharingConsent,
  readSharingStartedAt,
  recordSharingStarted,
  sharingStartedPath,
  tracePermissionForRun,
} from '../../src/local/improve-ai-model.mts';
import {
  MOST_TRACES_PER_UPLOAD,
  MOST_UPLOAD_BODY_BYTES,
  MOST_WAITING_TRACES,
  secretValuesToScrub,
  traceUploader,
  UPLOAD_TIMING,
  type UploadTiming,
} from '../../src/local/trace-upload.mts';
import { traceLog, tracesFolder, type TraceLine } from '../../src/local/traces.mts';

function stubTraceWrites(handler: Parameters<typeof stubFetch>[0]) {
  const writes = stubFetch(handler);
  stubFetch((url, init) => init.method === 'GET' ? json({ upload_version: 0 }) : writes(url, init));
  return writes;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  cleanDirs();
  vi.useRealTimers();
});

const SHARING_STARTED = new Date('2026-12-01T00:00:00.000Z');

function sharingEnv() {
  const env = tenv();
  writeLocalConfig(env, { ...STARTER, improveAiModel: true });
  recordSharingStarted(env, SHARING_STARTED);
  return env;
}

function traceWith(overrides: Partial<TraceLine> = {}, answerOverrides: Partial<TraceLine['answer']> = {}): TraceLine {
  return {
    v: 2,
    id: 'trace-1',
    run: 'run_00000001',
    conversation: null,
    at: '2026-12-16T09:30:00.000Z',
    phantom: '1.12.0',
    sensitivity: 'balanced',
    tiers: { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'gw', model: 'anthropic/claude-sonnet-5.5' } },
    decision: { picked: 'standard', reason: 'router:auto' },
    request: { messages: [{ role: 'user', content: 'Fix the build.' }] },
    answer: {
      account: 'zai',
      model: 'glm-5.4',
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

const UPLOAD_KEY: PhantomKeySource = { get: async () => 'sk-phantom-upload-test', refused: () => {} };

const uploaderWith = (env: ReturnType<typeof tenv>, sent: string[], options: { phantomKey?: PhantomKeySource; timing?: UploadTiming; secretValues?: string[] } = {}) =>
  traceUploader({
    env,
    phantomKey: options.phantomKey ?? UPLOAD_KEY,
    secretValues: options.secretValues ?? ['secret-in-trace'],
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
    const env = tenv();
    expect(readSharingStartedAt(env)).toBeNull();
    expect((await cli(['settings', '--improve-ai-model', 'on', '--json'], env)).code).toBe(0);
    expect(readSharingStartedAt(env)).not.toBeNull();
    expect((await cli(['settings', '--improve-ai-model', 'off', '--json'], env)).code).toBe(0);
    expect(readSharingStartedAt(env)).toBeNull();
  });

  it('describes what is shared, for how long, and how to turn it off and delete it', () => {
    const on = improveAiModelText(true, tracesFolder(tenv()));
    const kept = `${CLAIMS.improveAiModel.retentionDays} days`;
    for (const phrase of ['full prompt', kept, 'phantom settings --improve-ai-model off', 'phantom settings shared-traces delete', 'DO_NOT_TRACK=1']) {
      expect(on).toContain(phrase);
    }
    expect(on).not.toMatch(/zdr/i);
    const off = improveAiModelText(false, '/tmp/traces');
    expect(off).toContain('stops saving and uploading new traces');
    expect(off).toContain(kept);
    expect(off).toContain('/tmp/traces');
  });

  it('distinguishes hosted routing from saving traces and optional uploads on each consent surface', async () => {
    const env = tenv({ DO_NOT_TRACK: '1' });
    const fetch = stubFetch(() => json({}));
    const answers = [];
    for (const words of [['--help'], ['settings', '--help'], ['settings', '--improve-ai-model', 'on', '--table'],
      ['settings', 'show', '--table'], ['settings', '--improve-ai-model', 'off', '--table'], ['settings', 'show', '--table']]) {
      const result = await cli(words, env);
      expect(result.code, result.err).toBe(0);
      answers.push(result.out);
    }
    expect(calls(fetch)).toEqual([]);
    const dialog = improveAiModelAsk('/tmp/traces').join(' ');
    for (const text of [...answers, dialog]) {
      expect(text.replace(/\s+/g, ' ')).toMatch(/routing.*messages and tool results/i);
      expect(text).not.toMatch(/nothing is shared|shares nothing|stops all sharing/i);
    }
    for (const text of [answers[2], answers[3], dialog]) {
      expect(text).toContain('DO_NOT_TRACK');
      expect(text).toMatch(/local cop|saved locally|local traces/i);
    }
    expect(dialog).toContain('phantom settings shared-traces delete');
  });
});

describe('phantom settings shared-traces delete', () => {
  it('shows the active upload block in Report and keeps deletion separate from future uploads and local copies', async () => {
    const env = tenv({ DO_NOT_TRACK: '1' });
    writeLocalConfig(env, { ...STARTER, improveAiModel: true });
    saveMadeKey(env, 'sk-phantom-planted-improve-ai-model');
    const mock = stubFetch(() => json({ deleted_trace_count: 1 }));
    const report = await cli(['report', '--table'], env);
    const deletion = await cli(['settings', 'shared-traces', 'delete', '--table'], env);
    expect(report.code, report.err).toBe(0);
    expect(report.out).toContain('DO_NOT_TRACK');
    expect(deletion.code, deletion.err).toBe(0);
    expect(deletion.out).toContain('existing local copies');
    expect(deletion.out).toContain("PHANTOM key's workspace");
    expect(deletion.out).toContain('still on');
    expect(deletion.out).not.toContain('the next requests are shared');
    expect(calls(mock).map(c => c.method)).toEqual(['DELETE']);
  });

  it('deletes with the PHANTOM key and prints how many traces it deleted', async () => {
    const env = tenv();
    saveMadeKey(env, 'sk-phantom-planted-improve-ai-model');
    const mock = stubFetch(() => json({ deleted_trace_count: 3 }));
    const r = await cli(['settings', 'shared-traces', 'delete', '--json'], env);
    expect(r.code, r.err).toBe(0);
    expect(r.json()).toMatchObject({ deleted_trace_count: 3, improve_ai_model: false });
    expect(calls(mock)).toEqual([
      { url: `${BASE}/improve-ai-model/traces`, method: 'DELETE', headers: { Authorization: 'Bearer sk-phantom-planted-improve-ai-model' }, body: undefined },
    ]);
  });

  it('refuses without a PHANTOM key, and makes none, or with an argument it does not know', async () => {
    const mock = stubFetch(() => json({ deleted_trace_count: 0 }));
    const withoutKey = await cli(['settings', 'shared-traces', 'delete'], tenv());
    expect(withoutKey.error()).toMatchObject({ code: 'phantom_key_missing', message: 'Deleting shared traces requires the PHANTOM key used to upload them. This computer has no saved key.' });
    expect(mock).not.toHaveBeenCalled();
    const env = tenv();
    saveMadeKey(env, 'sk-phantom-planted');
    const wrongArgument = await cli(['settings', 'shared-traces', 'erase'], env);
    expect(wrongArgument.error().code).toBe('config_usage');
  });

  it('says when PHANTOM answers in an unexpected shape', async () => {
    const env = tenv();
    saveMadeKey(env, 'sk-phantom-planted-improve-ai-model');
    stubFetch(() => json({ ok: true }));
    const r = await cli(['settings', 'shared-traces', 'delete'], env);
    expect(r.error().code).toBe('unexpected_answer');
  });
});

describe('secretValuesToScrub', () => {
  it('gathers the relay token, resolved account keys, the PHANTOM key, saved account keys and secret-looking environment variables', () => {
    const env = tenv({ AI_GATEWAY_API_KEY: 'gateway-key-placeholder', SOME_API_TOKEN: 'token-placeholder', PUBLIC_VALUE: 'plain' });
    writeLocalConfig(env, STARTER);
    saveMadeKey(env, 'sk-phantom-test');
    const values = secretValuesToScrub(env, STARTER, { zai: 'zai-key-placeholder' }, 'relay-token-placeholder');
    for (const secret of ['relay-token-placeholder', 'zai-key-placeholder', 'sk-phantom-test', 'gateway-key-placeholder', 'token-placeholder']) expect(values).toContain(secret);
    expect(values).not.toContain('plain');
  });
});

describe('the trace uploader', () => {
  it('pins the first version through a lost acknowledgement and discards the rejected batch before receiving new work', async () => {
    const env = sharingEnv();
    let version = 0;
    const warnings: string[] = [];
    const mock = stubFetch((_url, init) => {
      if (init.method === 'GET') return json({ upload_version: version });
      if (version === 0) {
        version++;
        throw new TypeError('Lost acknowledgement');
      }
      const current = (init.headers as Record<string, string>)['x-phantom-trace-version'];
      return current === String(version) ? json({ stored_trace_count: 1 }) : json({ error: 'trace_version_changed' }, 409);
    });
    const uploader = uploaderWith(env, warnings);
    uploader.add(traceWith());
    await vi.waitFor(() => expect(warnings).toHaveLength(1));
    uploader.add(traceWith({ id: 'new-work' }));
    await uploader.close();
    const sent = calls(mock);
    expect(sent.map(x => x.method)).toEqual(['GET', 'POST', 'POST', 'GET', 'POST']);
    expect(sent.filter(x => x.method === 'GET').every(x => x.body === undefined && x.headers.authorization === 'Bearer sk-phantom-upload-test')).toBe(true);
    expect(sent.filter(x => x.method === 'POST').map(x => [x.headers['x-phantom-trace-version'], x.body.traces.map((trace: TraceLine) => trace.id)])).toEqual([
      ['0', ['trace-1']], ['0', ['trace-1']], ['1', ['new-work']],
    ]);
    expect(warnings[0]).toMatch(/delet/i);
  });

  it('does not send a body after consent changes while requesting a version', async () => {
    const env = sharingEnv();
    const mock = stubFetch(() => {
      recordSharingStarted(env, SHARING_STARTED);
      return json({ upload_version: 7 });
    });
    const uploader = uploaderWith(env, []);
    uploader.add(traceWith());
    await uploader.close();
    expect(calls(mock).map(x => x.method)).toEqual(['GET']);
    expect(calls(mock)[0].body).toBeUndefined();
  });

  it.each([null, {}, { upload_version: '0' }, { upload_version: 1.5 }, { upload_version: -1 }, { upload_version: 2147483648 }])(
    'never uploads under an invalid version response %j', async value => {
      const env = sharingEnv();
      const mock = stubFetch(() => json(value));
      const warnings: string[] = [];
      const uploader = uploaderWith(env, warnings);
      uploader.add(traceWith());
      await uploader.close();
      expect(calls(mock).map(x => x.method)).toEqual(['GET']);
      expect(warnings).toHaveLength(1);
    },
  );

  it('rejects an old server without sending prompts and refuses a changed account during a retry', async () => {
    const env = sharingEnv();
    const old = stubFetch(() => json({ error: 'method_not_allowed' }, 405));
    const warnings: string[] = [];
    const unsupported = uploaderWith(env, warnings);
    unsupported.add(traceWith());
    await unsupported.close();
    expect(calls(old).map(x => x.method)).toEqual(['GET']);
    expect(warnings).toHaveLength(1);
    let keys = 0;
    const mock = stubFetch((_url, init) => init.method === 'GET' ? json({ upload_version: 0 }) : json({}, 503));
    const uploader = uploaderWith(env, [], { phantomKey: { ...UPLOAD_KEY, get: async () => 'test-key-' + ++keys } });
    uploader.add(traceWith());
    await vi.waitFor(() => expect(keys).toBe(2));
    await uploader.close();
    expect(calls(mock).map(x => x.method)).toEqual(['GET', 'POST']);
  });

  it('accepts a legacy sharing date, keeps the consent ID local and skips a malformed replacement', async () => {
    const env = sharingEnv();
    const mock = stubTraceWrites(() => json({ stored_trace_count: 1 }));
    const file = sharingStartedPath(env);
    writeFileSync(file, JSON.stringify({ sharing_started_at: SHARING_STARTED.toISOString() }));
    const legacy = uploaderWith(env, []);
    legacy.add(traceWith());
    await legacy.close();
    expect(mock).toHaveBeenCalledTimes(1);
    recordSharingStarted(env, SHARING_STARTED);
    const consent = readSharingConsent(env)!;
    expect(consent.startedAt).toEqual(SHARING_STARTED.getTime());
    const current = uploaderWith(env, []);
    current.add(traceWith());
    await current.close();
    expect(mock).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(calls(mock))).not.toContain(consent.id);
    writeFileSync(file, JSON.stringify({ sharing_started_at: SHARING_STARTED.toISOString(), consent_id: null }));
    const invalid = uploaderWith(env, []);
    invalid.add(traceWith());
    await invalid.close();
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('does not post after the close deadline expires during key lookup', async () => {
    vi.useFakeTimers();
    const env = sharingEnv();
    const mock = stubFetch(() => json({ stored_trace_count: 1 }));
    const key = Promise.withResolvers<string>();
    const get = vi.fn(() => key.promise);
    const uploader = uploaderWith(env, [], { phantomKey: { ...UPLOAD_KEY, get } });
    uploader.add(traceWith());
    const finished = vi.fn();
    const closing = uploader.close().then(finished);
    await vi.advanceTimersByTimeAsync(FAST.flushOnCloseMs + 1);
    expect(get).toHaveBeenCalledOnce();
    expect(finished).toHaveBeenCalledOnce();
    key.resolve('sk-phantom-upload-test');
    await closing;
    await vi.advanceTimersByTimeAsync(0);
    expect(mock).not.toHaveBeenCalled();
  });

  it('never sends the rest of a batch after the user revokes sharing during its first post', async () => {
    const env = sharingEnv();
    const mock = stubTraceWrites(() => {
      forgetSharingStarted(env);
      return json({ stored_trace_count: MOST_TRACES_PER_UPLOAD });
    });
    const uploader = uploaderWith(env, []);
    for (let index = 0; index < MOST_TRACES_PER_UPLOAD + 1; index++) uploader.add(traceWith({ id: String(index) }));
    await uploader.close();
    expect(mock).toHaveBeenCalledOnce();
    expect(calls(mock)[0].body.traces).toHaveLength(MOST_TRACES_PER_UPLOAD);
  });

  it.each(['off', 'renewed', 'same millisecond', 'settings off', 'settings unreadable', 'do not track'])('rechecks sharing after waiting for a key with %s', async (change) => {
    const env = sharingEnv();
    const mock = stubFetch(() => json({ stored_trace_count: 1 }));
    const get = vi.fn(async () => {
      if (change === 'settings off') writeLocalConfig(env, { ...STARTER, improveAiModel: false });
      else if (change === 'settings unreadable') writeFileSync(localConfigPath(env), '{');
      else if (change === 'do not track') env.DO_NOT_TRACK = '1';
      else {
        forgetSharingStarted(env);
        if (change === 'renewed') recordSharingStarted(env, new Date('2026-12-17T00:00:00Z'));
        if (change === 'same millisecond') recordSharingStarted(env, SHARING_STARTED);
      }
      return UPLOAD_KEY.get();
    });
    const uploader = uploaderWith(env, [], { phantomKey: { ...UPLOAD_KEY, get } });
    uploader.add(traceWith());
    await uploader.close();
    await uploader.close();
    expect(get).toHaveBeenCalledTimes(1);
    expect(mock).not.toHaveBeenCalled();
  });

  it('never retries a failed upload under a later opt-in even if the clock went backwards', async () => {
    const env = sharingEnv();
    const mock = stubTraceWrites(() => {
      forgetSharingStarted(env);
      recordSharingStarted(env, new Date(SHARING_STARTED.getTime() - 1));
      return json({ error: 'unavailable' }, 503);
    });
    const uploader = uploaderWith(env, [], { timing: { ...FAST, firstRetryMs: 60_000 } });
    uploader.add(traceWith());
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(1));
    await uploader.close();
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it.each([200, 503])('prevents a lost upload acknowledgement from restoring a trace during deletion (HTTP %i)', async status => {
    const env = sharingEnv();
    saveMadeKey(env, 'sk-phantom-planted-improve-ai-model');
    const canSave = tracePermissionForRun(env);
    const uploader = uploaderWith(env, [], { timing: { ...FAST, firstRetryMs: 60_000 } });
    const stored = new Set<string>();
    const mock = stubTraceWrites(async (_url, init) => {
      if (init.method === 'DELETE') {
        const deleted = stored.size;
        stored.clear();
        await uploader.close();
        return json({ deleted_trace_count: deleted }, status);
      }
      for (const trace of JSON.parse(String(init.body)).traces) stored.add(trace.id);
      throw new TypeError('Lost upload acknowledgement');
    });
    uploader.add(traceWith());
    await vi.waitFor(() => expect(stored.has('trace-1')).toBe(true));
    const result = await cli(['settings', 'shared-traces', 'delete', '--json'], { ...env, DO_NOT_TRACK: '1' });
    if (status === 200) expect(result.json()).toMatchObject({ deleted_trace_count: 1, improve_ai_model: true });
    else expect(result.code).not.toBe(0);
    expect([...stored]).toEqual([]);
    expect(calls(mock).map(call => call.method)).toEqual(['POST', 'DELETE']);
    expect(canSave()).toBe(true);
  });

  it('drops a waiting trace after repeated confirmed deletion and still shares new requests', async () => {
    const env = sharingEnv();
    const canSave = tracePermissionForRun(env);
    expect(canSave()).toBe(true);
    saveMadeKey(env, 'sk-phantom-planted-improve-ai-model');
    const mock = stubTraceWrites((_url, init) => init.method === 'DELETE' ? json({ deleted_trace_count: 0 }) : json({ stored_trace_count: 1 }));
    const uploader = uploaderWith(env, [], { timing: UPLOAD_TIMING });
    uploader.add(traceWith({ id: 'old' }));
    for (let index = 0; index < 2; index++) {
      const result = await cli(['settings', 'shared-traces', 'delete', '--json'], env);
      expect(result.json()).toMatchObject({ deleted_trace_count: 0, improve_ai_model: true });
      expect(canSave()).toBe(true);
    }
    uploader.add(traceWith({ id: 'new', at: new Date().toISOString() }));
    await uploader.close();
    const sent = calls(mock).flatMap((call) => call.body?.traces ?? []);
    expect(sent.map((trace) => trace.id)).toEqual(['new']);
    forgetSharingStarted(env);
    recordSharingStarted(env, SHARING_STARTED);
    expect(canSave()).toBe(false);
    expect(tracePermissionForRun(env)()).toBe(true);
  });

  it('uploads saved traces in the background with secrets removed, and never mutates them', async () => {
    const env = sharingEnv();
    const mock = stubTraceWrites(() => json({ stored_trace_count: 1 }));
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

    writeLocalConfig(env, { ...STARTER, improveAiModel: true });
    recordSharingStarted(env, SHARING_STARTED);
    const before = uploaderWith(env, []);
    before.add(traceWith({ at: '2026-11-30T23:59:59.000Z' }));
    await before.close();
    expect(mock).not.toHaveBeenCalled();
  });

  it('gets the PHANTOM key only when a trace is ready to go, and tries later when PHANTOM cannot make one', async () => {
    const env = tenv();
    let asks = 0;
    const phantomKey: PhantomKeySource = {
      get: async () => {
        asks += 1;
        if (asks === 1) throw new Error('PHANTOM is down');
        return 'sk-phantom-upload-test';
      },
      refused: () => {},
    };
    const mock = stubTraceWrites(() => json({ stored_trace_count: 1 }));
    const off = uploaderWith(env, [], { phantomKey });
    off.add(traceWith());
    await off.close();
    expect(asks).toBe(0);

    writeLocalConfig(env, { ...STARTER, improveAiModel: true });
    recordSharingStarted(env, SHARING_STARTED);
    const warnings: string[] = [];
    const uploader = uploaderWith(env, warnings, { phantomKey });
    uploader.add(traceWith());
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(1));
    await uploader.close();
    expect(asks).toBe(2);
    expect(warnings).toEqual([]);
  });

  it('sends at most 50 traces, and skips one too big for any body', async () => {
    const env = sharingEnv();
    const mock = stubTraceWrites(() => json({ stored_trace_count: MOST_TRACES_PER_UPLOAD }));
    const uploader = uploaderWith(env, []);
    for (let index = 0; index < MOST_TRACES_PER_UPLOAD + 1; index += 1) uploader.add(traceWith({ id: `trace-${index}` }));
    uploader.add(traceWith({ id: 'too-big', request: { padding: 'x'.repeat(MOST_UPLOAD_BODY_BYTES) } }));
    await uploader.close();
    const sentBodies = calls(mock).map((call) => call.body.traces.length);
    expect(sentBodies).toEqual([MOST_TRACES_PER_UPLOAD, 1]);
  });

  it('tries later after a 5xx, waiting longer each time, and warns only when it gives up', async () => {
    const env = sharingEnv();
    let responses = 0;
    const mock = stubTraceWrites(() => {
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

  it('sends a refused batch one trace at a time, and drops the trace PHANTOM keeps refusing', async () => {
    const env = sharingEnv();
    const sizes: number[] = [];
    const mock = stubTraceWrites((_url, init) => {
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

  it('on 401, forgets the PHANTOM key so the next run makes a new one, stops for the run, and says so once', async () => {
    const env = sharingEnv();
    const mock = stubTraceWrites(() => json({ error: 'invalid_key' }, 401));
    const warnings: string[] = [];
    let refusals = 0;
    const uploader = uploaderWith(env, warnings, { phantomKey: { get: UPLOAD_KEY.get, refused: () => void (refusals += 1) } });
    uploader.add(traceWith({ id: 'one' }));
    uploader.add(traceWith({ id: 'two' }));
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(1));
    await uploader.close();
    expect(refusals).toBe(1);
    expect(warnings).toEqual(["PHANTOM refused this computer's PHANTOM key, so Improve AI model shares no more traces this run. The next run makes a new key."]);
  });

  it('drops the oldest waiting traces past its memory budget, with one warning', async () => {
    const env = sharingEnv();
    const mock = stubTraceWrites(() => json({ stored_trace_count: MOST_TRACES_PER_UPLOAD }));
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
