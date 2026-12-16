// docs: The traces of phantom on this computer, saved only while Improve AI model is on (`phantom settings --improve-ai-model on`, improve-ai-model.mts): one JSON line per finished request in <state>/local/traces/<YYYY-MM-DD>.<run>.jsonl, a file per day and phantom run (files mode 600, folders 700) with the run, versions, settings, tiers and decision, the request body and the whole answer in Chat Completions form (text, reasoning, tool calls, finish reason, usage). A request whose first messages an earlier line of the same file already holds is saved as only the messages after them and a pointer to that line with a hash of those messages (`prefix`); every other request is saved whole, and so is the next one after a write that failed partway or after another run deleted the file. Never a header, key or token. Once a line is saved, `onWritten` gets its whole trace (the uploader, trace-upload.mts). Past 2 GB the oldest files of other runs are deleted. Also reads them back with every request whole, for `phantom replay`, and sizes them for `phantom report`
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { appendFile, stat, unlink } from 'node:fs/promises';
import { makePrivateFolder, stateDir, type Env } from '../core/state.mts';
import { SENSITIVITIES, type LocalConfig, type Sensitivity, type Tier } from './config.mts';
import { shown } from './keys.mts';
import { withCurrentNames, type Outcome, type RequestRecord } from './request-log.mts';

type ToolCall = { id: string; type: string; function: { name: string; arguments: string } };

export type TraceLine = {
  v: 1 | 2;
  id: string;
  run: string;
  conversation: string | null;
  at: string;
  phantom: string;
  sensitivity: Sensitivity;
  tiers: LocalConfig['tiers'];
  decision: { picked: Tier; reason: string };
  request: unknown;
  answer: {
    account: string;
    model: string;
    status: number | null;
    outcome: Outcome;
    text: string | null;
    reasoning: string | null;
    tool_calls: ToolCall[];
    finish_reason: string | null;
    usage: unknown;
    ms: RequestRecord['ms'];
    raw?: string;
  };
};

type SavedLine = TraceLine & { prefix?: { id: string; messages: number; hash: string } };

function startHashes(messages: unknown[], hashOfMessagesBefore = ''): string[] {
  let hash = hashOfMessagesBefore;
  return messages.map((message) => (hash = createHash('sha256').update(hash).update(JSON.stringify(message)).digest('hex')));
}

const shortHash = (hash: string) => hash.slice(0, 16);

const startKey = (count: number, hash: string) => `${count} ${hash}`;

export type TraceInput = {
  record: RequestRecord;
  tiers: LocalConfig['tiers'];
  request: unknown;
  received: { sse: boolean; text: string };
};

export function tracesFolder(env: Env): string {
  return path.join(stateDir(env), 'local', 'traces');
}

const TRACES_CAP_BYTES = 2 * 1024 ** 3;

const TRACE_FILE = /^(\d{4}-\d{2}-\d{2})\.(run_[A-Za-z0-9]+)\.jsonl$/;

function traceFiles(folder: string): { name: string; day: string; run: string }[] {
  return readdirSync(folder)
    .sort()
    .flatMap((name) => {
      const match = TRACE_FILE.exec(name);
      return match ? [{ name, day: match[1], run: match[2] }] : [];
    });
}

export type TraceLog = {
  write: (input: TraceInput) => void;
  idle: () => Promise<void>;
};

export function traceLog(opts: { env: Env; warn: (line: string) => void; capBytes?: number; onWritten?: (trace: TraceLine) => void }): TraceLog {
  const folder = tracesFolder(opts.env);
  const cap = opts.capBytes ?? TRACES_CAP_BYTES;
  let queue = Promise.resolve();
  let total: number | null = null;
  const warned = new Set<string>();
  const warnOnce = (kind: string, line: string) => {
    if (warned.has(kind)) return;
    warned.add(kind);
    opts.warn(line);
  };

  let current = { file: '', size: 0, ids: new Set<string>(), idByStart: new Map<string, string>() };

  async function append(input: TraceInput): Promise<void> {
    if (total === null) {
      makePrivateFolder(opts.env, folder);
      total = (await filesWithSizes()).reduce((sum, file) => sum + file.size, 0);
    }
    const { id } = input.record;
    const file = path.join(folder, `${input.record.at.slice(0, 10)}.${input.record.run}.jsonl`);
    if (file !== current.file) current = { file, size: 0, ids: new Set(), idByStart: new Map() };
    const size = await sizeOf(file);
    const fileChangedSinceLastWrite = size !== current.size;
    if (fileChangedSinceLastWrite) current.idByStart = new Map();
    const idWrittenBefore = current.ids.has(id);
    current.ids.add(id);
    if (idWrittenBefore) for (const [key, idThere] of current.idByStart) if (idThere === id) current.idByStart.delete(key);
    const wholeTrace = traceLine(input);
    const { line, key } = withPrefix(wholeTrace, current.idByStart);
    const text = (fileChangedSinceLastWrite && size > 0 ? '\n' : '') + JSON.stringify(line) + '\n';
    await appendFile(file, text, { mode: 0o600 });
    current.size = size + Buffer.byteLength(text);
    if (!idWrittenBefore) current.idByStart.set(key, id);
    opts.onWritten?.(wholeTrace);
    total += Buffer.byteLength(text);
    if (total > cap) await trim(input.record.run);
  }

  async function sizeOf(file: string): Promise<number> {
    try {
      return (await stat(file)).size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw err;
    }
  }

  async function trim(run: string): Promise<void> {
    const files = await filesWithSizes();
    total = files.reduce((sum, file) => sum + file.size, 0);
    for (const oldest of files.filter((file) => file.run !== run)) {
      if (total <= cap) break;
      await unlink(path.join(folder, oldest.name)).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
      total -= oldest.size;
      warnOnce('cap', `Traces passed ${gb(cap)}, so phantom deleted the oldest file (${oldest.name}) in ${folder}.`);
    }
  }

  async function filesWithSizes(): Promise<{ name: string; run: string; size: number }[]> {
    const sized = await Promise.all(
      traceFiles(folder).map(async (file) => {
        try {
          return { ...file, size: (await stat(path.join(folder, file.name))).size };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw err;
        }
      }),
    );
    return sized.filter((file) => file !== null);
  }

  return {
    write(input) {
      queue = queue
        .then(() => append(input))
        .catch((err: NodeJS.ErrnoException) => {
          warnOnce('write', `phantom could not save a trace in ${folder} (${err.code ?? 'error'}). Requests still go through.`);
        });
    },
    idle: () => queue,
  };
}

function gb(bytes: number): string {
  return bytes % 1024 ** 3 === 0 ? `${bytes / 1024 ** 3} GB` : `${bytes} bytes`;
}

function withPrefix(trace: TraceLine, idByStart: Map<string, string>): { line: SavedLine; key: string } {
  const messages = (trace.request as { messages?: unknown } | null)?.messages;
  const list = Array.isArray(messages) ? messages : [];
  const hashes = startHashes(list);
  let prefix: SavedLine['prefix'];
  for (const [i, hash] of hashes.entries()) {
    const id = idByStart.get(startKey(i + 1, hash));
    if (id) prefix = { id, messages: i + 1, hash: shortHash(hash) };
  }
  const key = startKey(list.length, hashes.at(-1) ?? '');
  if (!prefix) return { line: trace, key };
  const { request, answer, ...head } = trace;
  return { line: { ...head, prefix, request: { ...(request as object), messages: list.slice(prefix.messages) }, answer }, key };
}

function traceLine({ record, tiers, request, received }: TraceInput): TraceLine {
  return {
    v: 2,
    id: record.id,
    run: record.run,
    conversation: record.conversation,
    at: record.at,
    phantom: record.phantom,
    sensitivity: record.sensitivity,
    tiers,
    decision: { picked: record.picked, reason: record.reason },
    request,
    answer: {
      account: record.account,
      model: record.model,
      status: record.status,
      outcome: record.outcome,
      ...answerOf(received),
      ms: record.ms,
    },
  };
}

type ReadAnswer = Pick<TraceLine['answer'], 'text' | 'reasoning' | 'tool_calls' | 'finish_reason' | 'usage' | 'raw'>;

function answerOf(received: TraceInput['received']): ReadAnswer {
  const answer: ReadAnswer = { text: null, reasoning: null, tool_calls: [], finish_reason: null, usage: null };
  const json = (text: string): Record<string, any> | null => {
    try {
      const value: unknown = JSON.parse(text);
      return value && typeof value === 'object' ? (value as Record<string, any>) : null;
    } catch {
      return null;
    }
  };
  let read = false;
  let streamError = false;
  if (received.sse) {
    const calls = new Map<string, ToolCall>();
    let lastCall: ToolCall | undefined;
    for (const line of received.text.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const chunk = json(line.slice(5).trim());
      if (!chunk) continue;
      read = true;
      if (chunk.error) streamError = true;
      if (chunk.usage) answer.usage = chunk.usage;
      const choice = chunk.choices?.[0];
      const delta = choice?.delta ?? {};
      const text = textOf(delta.content);
      if (text !== null) answer.text = (answer.text ?? '') + text;
      const reasoning = reasoningOf(delta);
      if (reasoning !== null) answer.reasoning = (answer.reasoning ?? '') + reasoning;
      for (const part of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        const key = typeof part.index === 'number' ? `index ${part.index}` : typeof part.id === 'string' ? `id ${part.id}` : null;
        let call = key === null ? lastCall : calls.get(key);
        if (!call) {
          call = { id: '', type: 'function', function: { name: '', arguments: '' } };
          calls.set(key ?? `call ${calls.size}`, call);
        }
        lastCall = call;
        call.id = part.id ?? call.id;
        call.type = part.type ?? call.type;
        call.function.name = part.function?.name ?? call.function.name;
        call.function.arguments += part.function?.arguments ?? '';
      }
      if (choice?.finish_reason) answer.finish_reason = choice.finish_reason;
    }
    answer.tool_calls = [...calls.values()];
  } else {
    const whole = json(received.text);
    const message = whole?.choices?.[0]?.message;
    if (message && typeof message === 'object') {
      read = true;
      answer.text = textOf(message.content);
      answer.reasoning = reasoningOf(message);
      answer.tool_calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      answer.finish_reason = whole!.choices[0].finish_reason ?? null;
      answer.usage = whole!.usage ?? null;
    }
  }
  const unfinished = !read || streamError || answer.finish_reason === null;
  if (unfinished && received.text) answer.raw = shown(received.text);
  return answer;
}

function textOf(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const texts = content.flatMap((part) => (typeof part?.text === 'string' ? [part.text as string] : []));
  return texts.length ? texts.join('') : null;
}

/** A message's reasoning: `reasoning_content`, else `reasoning` (some providers send both, one of them empty), or null. */
function reasoningOf(message: { reasoning_content?: unknown; reasoning?: unknown }): string | null {
  const reasoning = [message.reasoning_content, message.reasoning].find((value) => typeof value === 'string' && value !== '');
  return typeof reasoning === 'string' ? reasoning : null;
}

export async function* readTraces(env: Env, since: Date | null, onBadLine: () => void = () => {}): AsyncGenerator<TraceLine> {
  const folder = tracesFolder(env);
  if (!existsSync(folder)) return;
  const files = traceFiles(folder);
  const sinceDay = since?.toISOString().slice(0, 10);
  const runs = new Set(files.filter((file) => !sinceDay || file.day >= sinceDay).map((file) => file.run));
  for (const { name, run } of files) {
    if (!runs.has(run)) continue;
    const earlierLines = new Map<string, EarlierLine>();
    for await (const text of linesOf(path.join(folder, name))) {
      if (!text.trim()) continue;
      let line: unknown;
      try {
        line = JSON.parse(text);
      } catch {
        onBadLine();
        continue;
      }
      if ((line as { kind?: unknown } | null)?.kind !== undefined) continue;
      const whole = withWholeRequest(withCurrentTraceNames(line), earlierLines);
      if (!whole || !isTrace(whole.line)) {
        onBadLine();
        continue;
      }
      const trace = whole.line;
      const messages = (trace.request as { messages?: unknown } | null)?.messages;
      if (trace.v === 2 && Array.isArray(messages)) earlierLines.set(trace.id, { messages, hashes: whole.hashes ?? startHashes(messages) });
      yield trace;
    }
  }
}

type EarlierLine = { messages: unknown[]; hashes: string[] };

function withWholeRequest(line: unknown, earlierLines: Map<string, EarlierLine>): { line: unknown; hashes: string[] | null } | null {
  const { prefix, ...rest } = (line ?? {}) as Partial<SavedLine>;
  if (prefix === undefined) return { line, hashes: null };
  const earlier = earlierLines.get(prefix?.id);
  if (!earlier) return null;
  const own = (rest.request as { messages?: unknown } | null)?.messages;
  const startHash = earlier.hashes[prefix.messages - 1];
  if (!startHash || shortHash(startHash) !== prefix.hash || !Array.isArray(own)) return null;
  return {
    line: { ...rest, request: { ...(rest.request as object), messages: [...earlier.messages.slice(0, prefix.messages), ...own] } },
    hashes: [...earlier.hashes.slice(0, prefix.messages), ...startHashes(own, startHash)],
  };
}

async function* linesOf(file: string): AsyncGenerator<string> {
  let started: string[] = [];
  for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
    const pieces = (chunk as string).split('\n');
    if (pieces.length === 1) {
      started.push(pieces[0]);
      continue;
    }
    yield started.join('') + pieces[0];
    for (const line of pieces.slice(1, -1)) yield line;
    started = [pieces.at(-1)!];
  }
  const last = started.join('');
  if (last) yield last;
}

function withCurrentTraceNames(line: unknown): unknown {
  const named = withCurrentNames(line);
  if (named === null || typeof named !== 'object' || !('decision' in named)) return named;
  return { ...named, decision: withCurrentNames(named.decision) };
}

function isTrace(line: unknown): line is TraceLine {
  const t = line as Partial<TraceLine> | null;
  return (
    (t?.v === 1 || t?.v === 2) &&
    typeof t.id === 'string' &&
    typeof t.run === 'string' &&
    typeof t.at === 'string' &&
    !Number.isNaN(Date.parse(t.at)) &&
    (t.conversation === null || typeof t.conversation === 'string') &&
    SENSITIVITIES.includes(t.sensitivity!) &&
    (t.decision?.picked === 'standard' || t.decision?.picked === 'frontier') &&
    typeof t.decision.reason === 'string' &&
    typeof t.request === 'object'
  );
}

export function tracesSize(env: Env): { files: number; bytes: number } {
  const folder = tracesFolder(env);
  if (!existsSync(folder)) return { files: 0, bytes: 0 };
  const files = traceFiles(folder);
  return { files: files.length, bytes: files.reduce((sum, file) => sum + statSync(path.join(folder, file.name)).size, 0) };
}
