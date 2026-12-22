import { existsSync, readFileSync } from 'node:fs';
import { die } from '../core/errors.mts';
import type { Env } from '../core/state.mts';
import { TIERS, type Tier } from './config.mts';
import type { NoTierCause } from './decide.mts';
import { requestLogPaths, withCurrentNames, type Outcome, type RequestRecord } from './request-log.mts';
import { coverage, validExecution, type Execution } from './provider-evidence.mts';
import { shown } from './redact.mts';
import { maximumWorkers, type RequestOrigin } from './agent-headers.mts';

export type Report = {
  providerEvidence?: ReturnType<typeof providerEvidence>;
  byRole?: ReturnType<typeof requestRoles>;
  since: string | null;
  requests: number;
  from: string | null;
  to: string | null;
  tiers: Record<Tier, number>;
  models: {
    account: string;
    model: string;
    requests: number;
    measured_requests: number;
    tokens_in: number | null;
    tokens_out: number | null;
    total_ms_p50: number | null;
    total_ms_p95: number | null;
    first_byte_ms_p50: number | null;
  }[];
  reasons: { reason: string; requests: number; because?: { cause: string; requests: number }[] }[];
  conversations: { count: number; started_on_frontier: number; moved_up: number; came_back_down: number };
  failures: { outcome: Outcome; status: number | null; requests: number }[];
};

export function readRequests(env: Env): RequestRecord[] {
  return readRequestLog(env).records;
}

export function readRequestLog(env: Env): { records: RequestRecord[]; unreadable: number } {
  const { previous, current } = requestLogPaths(env);
  const lines = [previous, current]
    .filter((file) => existsSync(file))
    .flatMap((file) => readFileSync(file, 'utf8').split('\n'))
    .filter((line) => line.trim());
  const records = lines.flatMap((line) => {
    try {
      const record: unknown = withCurrentNames(JSON.parse(line));
      return isRecord(record) ? [record] : [];
    } catch {
      return [];
    }
  });
  return { records, unreadable: lines.length - records.length };
}

function isRecord(value: unknown): value is RequestRecord {
  const r = value as Partial<RequestRecord> | null;
  return (
    typeof r?.at === 'string' &&
    !Number.isNaN(Date.parse(r.at)) &&
    TIERS.includes(r.picked!) &&
    [r.reason, r.account, r.model, r.outcome].every((field) => typeof field === 'string') &&
    typeof r.ms?.total === 'number'
  );
}

export function parseSince(text: string, now: Date): Date {
  const back = /^(\d+)([hd])$/.exec(text);
  if (back) {
    const date = new Date(now.getTime() - Number(back[1]) * (back[2] === 'h' ? 3_600_000 : 86_400_000));
    if (Number.isNaN(date.getTime())) die(`--since ${text} goes back further than a date can. Try a smaller number, such as 30d, or a date such as 2026-11-28.`, 'local_report_since');
    return date;
  }
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (day) {
    const date = new Date(`${text}T00:00:00.000Z`);
    // 2026-02-31 parses as 3 March, so a date must come back as it was typed.
    if (!Number.isNaN(date.getTime()) && date.toISOString().startsWith(text)) return date;
  }
  die('--since takes hours or days back, such as 1h, 1d or 7d, or a date such as 2026-11-28.', 'local_report_since');
}

type Role = RequestOrigin['role'];

const roleNames: Record<Role, string> = {
  main: 'Main', worker: 'Workers', helper: 'Helpers', side: 'Side chats', title: 'Titles', compaction: 'Compaction', generate: 'Generation', unknown: 'Unknown',
};

function hasIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function roleOf({ origin, run }: RequestRecord): Role {
  if (!origin || typeof origin.role !== 'string' || !Object.hasOwn(roleNames, origin.role)) return 'unknown';
  if (origin.role !== 'worker') return origin.worker === undefined ? origin.role : 'unknown';
  return hasIdentifier(run) && Number.isInteger(origin.worker) && origin.worker >= 1 && origin.worker <= maximumWorkers ? 'worker' : 'unknown';
}

function requestRoles(records: RequestRecord[]) {
  const groups = groupBy(records, roleOf);
  return (Object.keys(roleNames) as Role[]).flatMap(role => {
    const rows = groups.get(role);
    if (!rows) return [];
    const attempts = rows.reduce((n, r) => n + 1 + (Array.isArray(r.priorAttempts) ? r.priorAttempts.length : 0), 0);
    const workers = role === 'worker' ? new Set(rows.map(r => JSON.stringify([r.run, r.origin?.worker]))).size : undefined;
    const frontier = rows.filter(r => r.picked === 'frontier').length;
    return [{
      role, requests: rows.length, attempts, standard: rows.length - frontier, frontier,
      ...(workers !== undefined && { workers }), interrupted: rows.filter(r => r.outcome === 'client-closed').length,
    }];
  });
}

export function roleLines(rows: NonNullable<Report['byRole']>) {
  return rows.map(row => {
    const name = row.role === 'worker' ? roleNames.worker + ' (' + row.workers + ')' : roleNames[row.role];
    const requests = row.requests + (row.requests === 1 ? ' request' : ' requests');
    const extra = row.attempts > row.requests ? ' · ' + row.attempts + ' attempts' : '';
    return name.padEnd(12) + ' ' + requests + ' · ' + row.frontier + ' Frontier' + extra;
  });
}

function providerEvidence(records: RequestRecord[]) {
  const measured: (Execution & { requestedModel: string | null; role: Role })[] = [];
  let attempts = records.length;
  for (const r of records) {
    const role = roleOf(r);
    if (validExecution(r.execution, r.tokens)) measured.push({ ...r.execution, requestedModel: shown(r.model), role });
    if (!Array.isArray(r.priorAttempts)) continue;
    attempts += r.priorAttempts.length;
    for (const prior of r.priorAttempts) {
      if (validExecution(prior?.execution, null) && prior.execution.completion === 'error') measured.push({ ...prior.execution, requestedModel: null, role });
    }
  }
  function metrics(rows: Execution[], count = rows.length) {
    const timing = rows.flatMap(e => e.firstOutputMs ?? []);
    const rates = rows.flatMap(e => e.generationTokensPerSecond ?? []);
    const cached = rows.flatMap(e => e.cachedInputTokens ?? []);
    const reasoning = rows.flatMap(e => e.reasoningTokens ?? []);
    return {
      coverage: coverage(rows.map(execution => ({ execution })), count),
      firstOutputMs: { p50: percentile(timing, 50), p95: percentile(timing, 95) },
      estimatedGenerationTokensPerSecondP50: percentile(rates, 50),
      reportedCachedInputTokens: cached.length ? sum(cached) : null,
      reportedReasoningTokens: reasoning.length ? sum(reasoning) : null,
    };
  }
  const groups = groupBy(measured, e => JSON.stringify([e.conditions,e.requestedModel,e.agent,e.agentVersion,e.role,e.via,e.upstream,e.effort,e.service]));
  return {
    ...metrics(measured, attempts), additionalAttempts: attempts - records.length,
    groups: [...groups.values()].map(rows => {
      const { conditions, requestedModel, agent, agentVersion, role, via, upstream, effort, service } = rows[0];
      return { conditions: conditions?.slice(0, 12) ?? null, requestedModel, agent, agentVersion, role, via, upstream, effort, service, ...metrics(rows) };
    }),
  };
}

export function summarize(all: RequestRecord[], since: Date | null): Report {
  const history = [...all].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const records = history.filter((r) => !since || new Date(r.at) >= since);
  const tiers = { standard: 0, frontier: 0 };
  for (const r of records) tiers[r.picked]++;

  const models = [...groupBy(records, (r) => `${r.account}\0${r.model}`).values()].map((group) => {
    const measured = group.flatMap(({tokens}) => tokens && Number.isSafeInteger(tokens.in) && Number.isSafeInteger(tokens.out) && tokens.in >= 0 && tokens.out >= 0 ? [tokens] : []);
    const totals = group.map((r) => r.ms.total);
    const firstBytes = group.flatMap((r) => (r.ms.first_byte === null ? [] : [r.ms.first_byte]));
    return {
      account: group[0].account,
      model: group[0].model,
      requests: group.length,
      measured_requests: measured.length,
      tokens_in: measured.length ? sum(measured.map(t => t.in)) : null,
      tokens_out: measured.length ? sum(measured.map(t => t.out)) : null,
      total_ms_p50: percentile(totals, 50),
      total_ms_p95: percentile(totals, 95),
      first_byte_ms_p50: percentile(firstBytes, 50),
    };
  });

  const conversations = { count: 0, started_on_frontier: 0, moved_up: 0, came_back_down: 0 };
  const historyKey = (r: RequestRecord) => {
    if (!hasIdentifier(r.conversation)) return null;
    if (!hasIdentifier(r.run)) {
      return r.run === undefined && r.origin === undefined && r.v === undefined ? JSON.stringify([r.conversation]) : null;
    }
    const role = roleOf(r);
    return JSON.stringify([r.run, role, role === 'worker' ? r.origin?.worker : null, r.conversation]);
  };
  const active = new Set(records.map(historyKey));
  active.delete(null);
  for (const group of groupBy(history.filter(r => active.has(historyKey(r))), historyKey).values()) {
    let sawStandard = false;
    let movedUp = false;
    let cameBack = false;
    for (const r of group) {
      if (r.picked === 'frontier' && sawStandard) movedUp = true;
      if (r.picked === 'standard' && movedUp) cameBack = true;
      if (r.picked === 'standard') sawStandard = true;
    }
    conversations.count++;
    if (group[0].picked === 'frontier') conversations.started_on_frontier++;
    if (movedUp) conversations.moved_up++;
    if (cameBack) conversations.came_back_down++;
  }

  const failed = records.filter((r) => r.outcome !== 'ok');
  return {
    ...(records.some(r => r.execution !== undefined || r.priorAttempts !== undefined) && { providerEvidence: providerEvidence(records) }),
    ...(records.length && { byRole: requestRoles(records) }),
    since: since?.toISOString() ?? null,
    requests: records.length,
    from: records[0]?.at ?? null,
    to: records.at(-1)?.at ?? null,
    tiers,
    models: mostFirst(models, (m) => `${m.account} ${m.model}`),
    reasons: mostFirst(
      [...groupBy(records, (r) => r.reason)].map(([reason, group]) => ({
        reason,
        requests: group.length,
        ...(reason === UNAVAILABLE && { because: mostFirst([...groupBy(group, (r) => (r.because && Object.hasOwn(CAUSE_WORDS, r.because) ? r.because : NOT_SAVED))].map(([cause, byCause]) => ({ cause, requests: byCause.length })), (x) => x.cause) }),
      })),
      (x) => x.reason,
    ),
    conversations,
    failures: mostFirst(
      [...groupBy(failed, (r) => `${r.outcome} ${r.status}`).values()].map((group) => ({ outcome: group[0].outcome, status: group[0].status, requests: group.length })),
      (f) => `${f.outcome} ${f.status}`,
    ),
  };
}

export const TIERS_TITLE = 'Tiers';
export const MODELS_TITLE = 'By account and model';
export const REASONS_TITLE = 'Reasons';

export function reportText(r: Report): string {
  if (!r.requests) return r.since ? `No requests saved since ${readableUtcTime(r.since)}.` : 'No requests saved yet. phantom saves one line per request while it runs (phantom pi).';
  const ms = (n: number | null) => (n === null ? 'none' : `${n.toLocaleString('en-US')} ms`);
  const requests = (n: number) => `${n} ${n === 1 ? 'request' : 'requests'}`;
  const evidence = r.providerEvidence;
  const c = evidence?.coverage;
  return [
    `${requests(r.requests)}, from ${readableUtcTime(r.from!)} to ${readableUtcTime(r.to!)}${r.since ? ` (since ${readableUtcTime(r.since)})` : ''}.`,
    '',
    TIERS_TITLE,
    `  Standard  ${requests(r.tiers.standard)}`,
    `  Frontier  ${requests(r.tiers.frontier)}`,
    '',
    ...(r.byRole ? ['Requests by role', ...roleLines(r.byRole).map(line=>'  '+line), ''] : []),
    MODELS_TITLE,
    ...r.models.flatMap((m) => [
      `  ${m.model} on ${m.account}: ${requests(m.requests)}, ${m.tokens_in === null || m.tokens_out === null ? 'usage unavailable' : `${m.tokens_in.toLocaleString('en-US')} tokens in, ${m.tokens_out.toLocaleString('en-US')} out${m.measured_requests < m.requests ? ` (${m.measured_requests}/${m.requests} measured)` : ''}`}`,
      `    total time: median ${ms(m.total_ms_p50)}, 95th percentile ${ms(m.total_ms_p95)}; first byte: median ${ms(m.first_byte_ms_p50)}`,
    ]),
    '',
    ...(evidence && c ? [
      'Provider evidence',
      `  ${c.observed}/${c.attempts} attempts recorded  ·  ${c.full} full  ·  ${c.partial} partial  ·  ${c.insufficient} insufficient  ·  ${c.missing} missing`,
      `  Matched model ${c.matched}/${c.attempts}  ·  Cache usage ${c.cached}/${c.attempts}  ·  Reasoning usage ${c.reasoning}/${c.attempts}`,
      ...(c.streamed ? [`  First output  ${c.firstOutput}/${c.streamed} streams  ·  median ${ms(evidence.firstOutputMs.p50)}  ·  95th percentile ${ms(evidence.firstOutputMs.p95)}`] : []),
      '',
    ] : []),
    REASONS_TITLE,
    ...r.reasons.map((x) => `  ${x.reason}: ${x.requests}${x.because ? `, no tier from PHANTOM: ${x.because.map((b) => `${b.requests} ${causeInWords(b.cause)}`).join(', ')}` : ''}`),
    '',
    `Routing histories  ${r.conversations.count} · ${r.conversations.started_on_frontier} first seen on Frontier · ${r.conversations.moved_up} moved up · ${r.conversations.came_back_down} came back down to Standard`,
    `Failures: ${r.failures.length ? r.failures.map((f) => `${f.requests} ${f.outcome}${f.status === null ? '' : ` (${f.status})`}`).join(', ') : 'none'}.`,
  ].join('\n');
}

const UNAVAILABLE = 'router:unavailable';

const NOT_SAVED = 'not-saved';

/** Logged by an older phantom, from before it made its own key, for a run with no PHANTOM key. */
const NO_PHANTOM_KEY = 'no-phantom-key';

const CAUSE_WORDS: Record<NoTierCause | typeof NOT_SAVED | typeof NO_PHANTOM_KEY, string> = {
  'no-phantom-key': 'no PHANTOM key',
  'key-refused': 'PHANTOM key refused',
  'rate-limited': 'too many requests',
  'request-too-large': 'request too large',
  'timed-out': 'no answer within 5 seconds',
  unreachable: 'PHANTOM unreachable',
  'server-error': 'PHANTOM not answering',
  'bad-answer': 'an answer with no tier',
  'phantom-error': 'an error in phantom',
  'not-saved': 'cause not saved',
};

export const causeInWords = (cause: string) => CAUSE_WORDS[cause as keyof typeof CAUSE_WORDS];

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function readableUtcTime(iso: string): string {
  const month = MONTH_NAMES[Number(iso.slice(5, 7)) - 1];
  const day = Number(iso.slice(8, 10));
  return `${month} ${day}, ${iso.slice(0, 4)} ${iso.slice(11, 16)} UTC`;
}

function groupBy<T, K>(items: T[], key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

function mostFirst<T extends { requests: number }>(rows: T[], name: (row: T) => string): T[] {
  return [...rows].sort((a, b) => b.requests - a.requests || name(a).localeCompare(name(b)));
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1];
}
