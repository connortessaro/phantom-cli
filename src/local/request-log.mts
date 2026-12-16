// docs: The request log of phantom on this computer: one JSON line per finished request in <state>/local/requests.jsonl (mode 600), with the run, the phantom version and sensitivity, the tier picked and why, account, model, outcome, the error code, three timings, token counts and the messages' counts (signals), never message text, keys or headers. Past 10 MB the file moves to requests.1.jsonl, replacing the older one
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { appendFile, readFile, rename, stat, unlink } from 'node:fs/promises';
import { makePrivateFolder, stateDir, type Env } from '../core/state.mts';
import type { Sensitivity, Tier } from './config.mts';
import type { Signals } from './decide.mts';

export type Outcome = 'ok' | 'upstream-error' | 'stream-failed' | 'client-closed' | 'unreachable' | 'not-signed-in';

export type RequestRecord = {
  v: 2;
  at: string;
  id: string;
  run: string;
  phantom: string;
  sensitivity: Sensitivity;
  conversation: string | null;
  messages: number;
  stream: boolean;
  picked: Tier;
  reason: string;
  account: string;
  model: string;
  because?: string;
  code?: string;
  status: number | null;
  outcome: Outcome;
  ms: { decide: number; first_byte: number | null; total: number };
  tokens: { in: number; out: number } | null;
  signals: Signals;
};

function currentReason(reason: string): string {
  return reason.startsWith('switchyard:') ? `router:${reason.slice('switchyard:'.length)}` : reason;
}

export function withCurrentNames(line: unknown): unknown {
  if (line === null || typeof line !== 'object' || Array.isArray(line)) return line;
  const { switchyard_sha, switchyard, ...rest } = line as Record<string, unknown>;
  return {
    ...rest,
    ...(switchyard_sha !== undefined && !('router_version' in rest) && { router_version: switchyard_sha }),
    ...(switchyard !== undefined && !('router' in rest) && { router: switchyard }),
    ...(typeof rest.reason === 'string' && { reason: currentReason(rest.reason) }),
  };
}

export function requestLogPaths(env: Env): { current: string; previous: string } {
  const folder = path.join(stateDir(env), 'local');
  return { current: path.join(folder, 'requests.jsonl'), previous: path.join(folder, 'requests.1.jsonl') };
}

const LOG_CAP_BYTES = 10 * 1024 * 1024;

export type RequestLog = {
  write: (record: RequestRecord) => void;
  idle: () => Promise<void>;
};

export function requestLog(opts: { env: Env; warn: (line: string) => void; capBytes?: number }): RequestLog {
  const { current, previous } = requestLogPaths(opts.env);
  const cap = opts.capBytes ?? LOG_CAP_BYTES;
  let queue = Promise.resolve();
  let warned = false;
  let folderMade = false;

  async function append(line: string): Promise<void> {
    if (!folderMade) makePrivateFolder(opts.env, path.dirname(current));
    folderMade = true;
    if ((await sizeOf(current)) >= cap) await moveAside();
    await appendFile(current, line, { mode: 0o600 });
  }

  async function moveAside(): Promise<void> {
    const taken = `${current}.${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      await rename(current, taken);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    if ((await sizeOf(taken)) >= cap) return rename(taken, previous);
    await appendFile(current, await readFile(taken), { mode: 0o600 });
    await unlink(taken);
  }

  return {
    write(record) {
      const line = JSON.stringify(record) + '\n';
      queue = queue.then(() => append(line)).catch((err: NodeJS.ErrnoException) => {
        if (warned) return;
        warned = true;
        opts.warn(`phantom could not save the request log at ${current} (${err.code ?? 'error'}). Requests still go through.`);
      });
    },
    idle: () => queue,
  };
}

async function sizeOf(file: string): Promise<number> {
  return stat(file).then((s) => s.size, () => 0);
}
