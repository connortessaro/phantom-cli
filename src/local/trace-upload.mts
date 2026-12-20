import { readSession } from '../chatgpt/session.mts';
import { savedPhantomKey, type PhantomKeySource } from '../agents/phantom-key.mts';
import { apiBase } from '../core/request.mts';
import type { Env } from '../core/state.mts';
import { VERSION } from '../core/version.mts';
import { isPlanAccount, type LocalConfig } from './config.mts';
import { doNotTrack, improveAiModelSaved, IMPROVE_AI_MODEL_TRACES_PATH, readSharingConsent } from './improve-ai-model.mts';
import { resolveKey } from './keys.mts';
import { redactSecrets } from './redact.mts';
import type { TraceLine } from './traces.mts';

export const MOST_TRACES_PER_UPLOAD = 50;
export const MOST_UPLOAD_BODY_BYTES = 3_500_000;
export const MOST_WAITING_TRACES = 500;
export const MOST_WAITING_BYTES = 8_000_000;
export const UPLOAD_TIMEOUT_MS = 30_000;

export type UploadTiming = { waitBeforeUploadMs: number; firstRetryMs: number; longestRetryMs: number; flushOnCloseMs: number };

export const UPLOAD_TIMING: UploadTiming = { waitBeforeUploadMs: 2_000, firstRetryMs: 30_000, longestRetryMs: 10 * 60_000, flushOnCloseMs: 3_000 };

export type TraceUploader = { add: (trace: TraceLine) => void; close: () => Promise<void> };

export type TraceUploaderOptions = {
  env: Env;
  phantomKey: PhantomKeySource;
  secretValues: readonly string[];
  warn: (line: string) => void;
  timing?: UploadTiming;
};

type UploadAnswer = { kind: 'stored' } | { kind: 'refused-batch' } | { kind: 'try-later' } | { kind: 'refused-key' } | { kind: 'stop'; status: number } | { kind: 'closed' } | { kind: 'consent-changed' };

type PreparedTrace = { consentId: string; json: string; bytes: number };

function answerOf(status: number): UploadAnswer {
  if (status >= 200 && status < 300) return { kind: 'stored' };
  if (status === 401) return { kind: 'refused-key' };
  if (status === 400 || status === 413) return { kind: 'refused-batch' };
  if (status === 408 || status === 429 || status >= 500) return { kind: 'try-later' };
  return { kind: 'stop', status };
}

export function traceUploader(opts: TraceUploaderOptions): TraceUploader {
  const timing = opts.timing ?? UPLOAD_TIMING;
  const url = `${apiBase(opts.env.PHANTOM_BASE_URL)}${IMPROVE_AI_MODEL_TRACES_PATH}`;
  const bodyStart = `{"cli_version":${JSON.stringify(VERSION)},"traces":[`;
  const emptyBodyBytes = Buffer.byteLength(`${bodyStart}]}`);
  const closing = new AbortController();
  let arrived: { consentId: string; trace: TraceLine }[] = [];
  let prepared: PreparedTrace[] = [];
  let preparedBytes = 0;
  let tracesToSendAlone = 0;
  let stopped = false;
  let closed = false;
  let warned = false;
  let retryMs = timing.firstRetryMs;
  let timer: NodeJS.Timeout | null = null;
  let pumping: Promise<void> | null = null;

  const warnOnce = (line: string) => {
    if (warned) return;
    warned = true;
    opts.warn(line);
  };

  const stop = () => {
    stopped = true;
    arrived = [];
    prepared = [];
  };

  function schedule(ms: number): void {
    if (timer || stopped || closed) return;
    timer = setTimeout(() => {
      timer = null;
      void startPump();
    }, ms);
    timer.unref();
  }

  function startPump(): Promise<void> {
    pumping ??= pump().finally(() => {
      pumping = null;
    });
    return pumping;
  }

  function activeConsent() {
    return doNotTrack(opts.env) || !improveAiModelSaved(opts.env) ? null : readSharingConsent(opts.env);
  }

  function prepareArrived(consentId: string): void {
    prepared = prepared.filter((entry) => entry.consentId === consentId);
    preparedBytes = prepared.reduce((sum, entry) => sum + entry.bytes, 0);
    tracesToSendAlone = Math.min(tracesToSendAlone, prepared.length);
    const traces = arrived;
    arrived = [];
    for (const entry of traces) {
      if (entry.consentId !== consentId) continue;
      const json = JSON.stringify(redactSecrets(entry.trace, opts.secretValues));
      const bytes = Buffer.byteLength(json);
      if (emptyBodyBytes + bytes > MOST_UPLOAD_BODY_BYTES) continue;
      prepared.push({ consentId, json, bytes });
      preparedBytes += bytes;
    }
    while (prepared.length > MOST_WAITING_TRACES || preparedBytes > MOST_WAITING_BYTES) {
      const dropped = prepared.shift();
      if (!dropped) break;
      preparedBytes -= dropped.bytes;
      warnOnce('Improve AI model is behind, so it dropped the oldest trace that had not gone yet.');
    }
  }

  function nextBatch(): PreparedTrace[] {
    const most = tracesToSendAlone > 0 ? 1 : MOST_TRACES_PER_UPLOAD;
    const batch: PreparedTrace[] = [];
    let bodyBytes = emptyBodyBytes;
    for (const trace of prepared) {
      const addedBytes = trace.bytes + (batch.length ? 1 : 0);
      if (batch.length === most || bodyBytes + addedBytes > MOST_UPLOAD_BODY_BYTES) break;
      batch.push(trace);
      bodyBytes += addedBytes;
    }
    return batch;
  }

  async function send(batch: PreparedTrace[], consentId: string): Promise<UploadAnswer> {
    try {
      const phantomKey = await opts.phantomKey.get();
      const body = `${bodyStart}${batch.map((trace) => trace.json).join(',')}]}`;
      if (closing.signal.aborted) return { kind: 'closed' };
      if (activeConsent()?.id !== consentId) return { kind: 'consent-changed' };
      const answer = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${phantomKey}`, 'content-type': 'application/json', 'user-agent': `phantom-local/${VERSION}` },
        body,
        redirect: 'error',
        signal: AbortSignal.any([closing.signal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)]),
      });
      await answer.body?.cancel().catch(() => {});
      return answerOf(answer.status);
    } catch {
      return closing.signal.aborted ? { kind: 'closed' } : { kind: 'try-later' };
    }
  }

  function settled(batch: PreparedTrace[]): void {
    prepared = prepared.slice(batch.length);
    preparedBytes = Math.max(0, preparedBytes - batch.reduce((sum, trace) => sum + trace.bytes, 0));
    tracesToSendAlone = Math.max(0, tracesToSendAlone - batch.length);
  }

  async function pump(): Promise<void> {
    while (!stopped && !closing.signal.aborted) {
      const consent = activeConsent();
      if (!consent) return stop();
      prepareArrived(consent.id);
      if (!prepared.length) return;
      const batch = nextBatch();
      const answer = await send(batch, consent.id);
      switch (answer.kind) {
        case 'consent-changed':
        case 'stored':
          retryMs = timing.firstRetryMs;
          settled(batch);
          break;
        case 'refused-batch':
          if (batch.length === 1) settled(batch);
          else tracesToSendAlone = batch.length;
          break;
        case 'try-later':
          schedule(retryMs);
          retryMs = Math.min(retryMs * 2, timing.longestRetryMs);
          return;
        case 'refused-key':
          opts.phantomKey.refused();
          warnOnce("PHANTOM refused this computer's PHANTOM key, so Improve AI model shares no more traces this run. The next run makes a new key.");
          return stop();
        case 'stop':
          warnOnce(`PHANTOM answered a trace upload with HTTP ${answer.status}, so Improve AI model shares no more traces this run.`);
          return stop();
        case 'closed':
          return;
        default: {
          const unhandled: never = answer;
          return unhandled;
        }
      }
    }
  }

  return {
    add(trace) {
      if (stopped || closed) return;
      const consent = activeConsent();
      if (!consent) return stop();
      const writtenAt = Date.parse(trace.at);
      if (!Number.isFinite(writtenAt) || writtenAt < consent.startedAt) return;
      arrived.push({ consentId: consent.id, trace });
      schedule(timing.waitBeforeUploadMs);
    },
    async close() {
      if (closing.signal.aborted) return;
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      const expired = new Promise<void>((resolve) => closing.signal.addEventListener('abort', () => resolve(), { once: true }));
      const deadline = setTimeout(() => closing.abort(), timing.flushOnCloseMs);
      deadline.unref();
      try {
        const flush = pumping ? pumping.then(startPump) : startPump();
        await Promise.race([flush, expired]);
      } finally {
        clearTimeout(deadline);
        closing.abort();
        stop();
      }
    },
  };
}

const SECRET_VARIABLE = /(?:KEY|TOKEN|SECRET|PASSWORD)$/i;

export function secretValuesToScrub(env: Env, config: LocalConfig, resolvedAccountKeys: Record<string, string>, relayToken: string): string[] {
  const values = [relayToken, ...Object.values(resolvedAccountKeys)];
  const tryAdding = (read: () => (string | null | undefined)[]) => {
    try {
      for (const value of read()) if (value) values.push(value);
    } catch {
    }
  };
  tryAdding(() => [savedPhantomKey(env)]);
  for (const [name, account] of Object.entries(config.accounts)) {
    if (isPlanAccount(account) || Object.hasOwn(resolvedAccountKeys, name)) continue;
    tryAdding(() => {
      const lookup = resolveKey(env, name, account);
      return [lookup.found ? lookup.key : null];
    });
  }
  tryAdding(() => {
    const session = readSession(env);
    return session.kind === 'signed-out' ? [] : [session.account.access_token, session.account.refresh_token];
  });
  for (const [name, value] of Object.entries(env)) if (SECRET_VARIABLE.test(name) && value) values.push(value);
  return values;
}
