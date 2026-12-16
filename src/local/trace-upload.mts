// docs: The uploader of Improve AI model inside the relay (`phantom pi|opencode|claude|codex`): traces.mts hands it each trace once the trace is saved on this computer, and in the background, never in a request's way, it sends them with secrets removed (redact.mts) to POST /improve-ai-model/traces on the Phantom key, in batches of at most 50 traces and 3.5 MB of body. It waits with at most 500 traces and 8 MB in memory, dropping the oldest past that with one warning. Before each batch it reads the moment Improve AI model was turned on (improve-ai-model.mts): with none it stops and drops what waits (turned off), and it never sends a trace from before that moment. It never sends a request served by Phantom AI's private router (phantom:zdr) or by a Phantom AI model the model list marks ZDR, nor one whose Phantom AI model it can't check (`shareableTraceCheck`). Each trace leaves the queue once: when stored, or when Phantom's server refuses it alone (400 or 413; a refused batch is sent again one trace at a time, and a trace too big for any batch is never sent). A network error, 408, 429 or 5xx keeps the queue and tries again later, waiting longer each time; 401 or any other answer stops uploads for the run. Closing the relay flushes for at most 3 seconds. Failures print at most one warning line per run, and never a key. `secretValuesToScrub` gathers every key the CLI can resolve, for the exact-value scrub
import { readSession } from '../chatgpt/session.mts';
import { phantomProviderCredential, resolveApiKey } from '../agents/phantom-key.mts';
import { apiBase } from '../core/request.mts';
import type { Env } from '../core/state.mts';
import { VERSION } from '../core/version.mts';
import { PHANTOM_AI, phantomRouterNamed } from './accounts.mts';
import { isPlanAccount, type LocalConfig } from './config.mts';
import { IMPROVE_AI_MODEL_TRACES_PATH, readSharingStartedAt } from './improve-ai-model.mts';
import { resolveKey } from './keys.mts';
import type { ModelEntry } from './models.mts';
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
  phantomKey: string;
  secretValues: readonly string[];
  shareable: (trace: TraceLine) => Promise<boolean>;
  warn: (line: string) => void;
  timing?: UploadTiming;
};

type UploadAnswer = { kind: 'stored' } | { kind: 'refused-batch' } | { kind: 'try-later' } | { kind: 'refused-key' } | { kind: 'stop'; status: number } | { kind: 'closed' };

type PreparedTrace = { writtenAt: number; json: string; bytes: number };

const PRIVATE_ROUTER_ID = phantomRouterNamed('phantom:zdr');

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
  let arrived: TraceLine[] = [];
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

  async function prepareArrived(): Promise<void> {
    const traces = arrived;
    arrived = [];
    for (const trace of traces) {
      if (!(await opts.shareable(trace))) continue;
      const json = JSON.stringify(redactSecrets(trace, opts.secretValues));
      const bytes = Buffer.byteLength(json);
      if (emptyBodyBytes + bytes > MOST_UPLOAD_BODY_BYTES) continue;
      prepared.push({ writtenAt: Date.parse(trace.at), json, bytes });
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

  async function send(batch: PreparedTrace[]): Promise<UploadAnswer> {
    try {
      const answer = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${opts.phantomKey}`, 'content-type': 'application/json', 'user-agent': `phantom-local/${VERSION}` },
        body: `${bodyStart}${batch.map((trace) => trace.json).join(',')}]}`,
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
      const sharingStartedAt = readSharingStartedAt(opts.env);
      if (sharingStartedAt === null) return stop();
      await prepareArrived();
      prepared = prepared.filter((trace) => trace.writtenAt >= sharingStartedAt);
      preparedBytes = prepared.reduce((sum, trace) => sum + trace.bytes, 0);
      if (!prepared.length) return;
      const batch = nextBatch();
      const answer = await send(batch);
      switch (answer.kind) {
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
          warnOnce('Phantom AI refused the Phantom key, so Improve AI model shares no more traces this run. Run phantom logout, then phantom login.');
          return stop();
        case 'stop':
          warnOnce(`Phantom AI answered a trace upload with HTTP ${answer.status}, so Improve AI model shares no more traces this run.`);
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
      arrived.push(trace);
      schedule(timing.waitBeforeUploadMs);
    },
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      const deadline = setTimeout(() => closing.abort(), timing.flushOnCloseMs);
      deadline.unref();
      try {
        await pumping;
        await startPump();
      } finally {
        clearTimeout(deadline);
        closing.abort();
      }
    },
  };
}

export function shareableTraceCheck(accounts: LocalConfig['accounts'], listPhantomModels: () => Promise<ModelEntry[] | null>): (trace: TraceLine) => Promise<boolean> {
  let phantomModels: Promise<ModelEntry[] | null> | null = null;
  return async (trace) => {
    const account = Object.hasOwn(accounts, trace.answer.account) ? accounts[trace.answer.account] : undefined;
    if (!account) return false;
    if (account.provider !== PHANTOM_AI.provider) return true;
    const routerId = phantomRouterNamed(trace.answer.model);
    if (routerId === PRIVATE_ROUTER_ID) return false;
    if (routerId !== undefined) return true;
    phantomModels ??= listPhantomModels();
    const models = await phantomModels;
    if (models === null) phantomModels = null;
    const listed = models?.find((model) => model.id === trace.answer.model);
    return listed !== undefined && listed.zdr !== true;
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
  tryAdding(() => [resolveApiKey(env)?.key]);
  tryAdding(() => [phantomProviderCredential(env)]);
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
