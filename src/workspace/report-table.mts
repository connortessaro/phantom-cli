import { TIERS, type Tier } from '../local/config.mts';
import { causeInWords, reportText, roleLines, type Report } from '../local/report.mts';
import { cut } from '../core/style.mts';

export type ReportLineKind = 'title' | 'header' | 'row' | 'plain';
export type ReportLine = { kind: ReportLineKind; text: string };

export const compactCount = (n: number) => (n < 1000 ? String(n) : n < 1_000_000 ? `${(n / 1000).toFixed(1)}K` : `${(n / 1_000_000).toFixed(1)}M`);

const TIER_LABEL: Record<Tier, string> = { standard: 'Standard', frontier: 'Frontier' };
const TIER_LABEL_WIDTH = 10;
const COUNT_WIDTH = 6;
const PERCENT_WIDTH = 5;
const TIER_BAR_MAX = 30;
const REASON_BAR_MAX = 12;
const MIN_BAR = 4;
const MODEL_COLUMN_MIN = 14;
const MODEL_COLUMN_MAX = 46;
const TOKENS_FROM_WIDTH = 56;
const LATENCY_FROM_WIDTH = 70;
const FIRST_BYTE_FROM_WIDTH = 90;
const TOKENS_WIDTH = 17;
const MILLISECONDS_WIDTH = 9;
const FIRST_BYTE_WIDTH = 13;
const REASON_LABEL_MIN = 12;
const TITLE_MARK_WIDTH = 2;

const REASON_WORDS: Record<string, string> = {
  'retry-choice': 'Your retry choice',
  helper: "helper agent's side job",
  'too-large': 'too large to move up',
  image: 'has an image',
  'router:fall_open': 'Standard by default',
  'router:dimensions': 'Task complexity',
  'router:capable_hold': 'Kept Frontier',
  'router:override': 'Recovery override',
  'router:unavailable': 'PHANTOM gave no tier',
};

const reasonInWords = (reason: string) => REASON_WORDS[reason] ?? reason.replaceAll('-', ' ').replace(':', ': ');

const barOf = (share: number, width: number) => {
  const filled = Math.round(share * width);
  return '━'.repeat(filled) + '─'.repeat(width - filled);
};

const milliseconds = (value: number | null) => (value === null ? '–' : value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${value} ms`);

export function percentOf(part: number, whole: number) {
  if (!whole) return '–';
  const rounded = Math.round((100 * part) / whole);
  if (rounded === 0 && part > 0) return '<1%';
  if (rounded === 100 && part < whole) return '>99%';
  return rounded + '%';
}

function periodInWords(from: string, to: string, timeZone: string | undefined): string {
  const clock = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
  const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone });
  const start = new Date(from);
  const end = new Date(to);
  const sameDay = day.format(start) === day.format(end);
  return sameDay ? `${day.format(start)} ${clock.format(start)} – ${clock.format(end)}` : `${day.format(start)} ${clock.format(start)} – ${day.format(end)} ${clock.format(end)}`;
}

export function reportTableLines(report: Report, width: number, timeZone?: string): ReportLine[] {
  if (!report.requests) return reportText(report).split('\n').map((text) => ({ kind: 'plain', text: cut(text, width) }));

  const plain = (text: string): ReportLine => ({ kind: 'plain', text: cut(text, width) });
  const row = (text: string): ReportLine => ({ kind: 'row', text: cut(text, width) });
  const header = (text: string): ReportLine => ({ kind: 'header', text: cut(text, width) });
  const title = (text: string): ReportLine => ({ kind: 'title', text: cut(text, width - TITLE_MARK_WIDTH) });
  const blank = plain('');

  const lines: ReportLine[] = [plain(`${periodInWords(report.from!, report.to!, timeZone)} (local time)`), blank];

  lines.push(title('Tiers'));
  const tierBarWidth = Math.min(TIER_BAR_MAX, width - TIER_LABEL_WIDTH - COUNT_WIDTH - PERCENT_WIDTH - 2);
  for (const tier of TIERS) {
    const requests = report.tiers[tier];
    const bar = tierBarWidth >= MIN_BAR ? `${barOf(requests / report.requests, tierBarWidth)}  ` : '';
    lines.push(row(`${TIER_LABEL[tier].padEnd(TIER_LABEL_WIDTH)}${bar}${String(requests).padStart(COUNT_WIDTH)}${percentOf(requests, report.requests).padStart(PERCENT_WIDTH)}`));
  }
  lines.push(blank);

  lines.push(title('Models'));
  const showsTokens = width >= TOKENS_FROM_WIDTH;
  const showsLatency = width >= LATENCY_FROM_WIDTH;
  const showsFirstByte = width >= FIRST_BYTE_FROM_WIDTH;
  const fixedColumnsWidth = COUNT_WIDTH + (showsTokens ? TOKENS_WIDTH : 0) + (showsLatency ? 2 * MILLISECONDS_WIDTH : 0) + (showsFirstByte ? FIRST_BYTE_WIDTH : 0);
  const modelColumnWidth = Math.min(MODEL_COLUMN_MAX, Math.max(MODEL_COLUMN_MIN, width - fixedColumnsWidth - 1));
  const columnsOf = (cells: { requests: string; tokens: string; median: string; slowest: string; firstByte: string }) =>
    cells.requests.padStart(COUNT_WIDTH) +
    (showsTokens ? cells.tokens.padStart(TOKENS_WIDTH) : '') +
    (showsLatency ? cells.median.padStart(MILLISECONDS_WIDTH) + cells.slowest.padStart(MILLISECONDS_WIDTH) : '') +
    (showsFirstByte ? cells.firstByte.padStart(FIRST_BYTE_WIDTH) : '');
  lines.push(header(`${'MODEL · ACCOUNT'.padEnd(modelColumnWidth)}${columnsOf({ requests: 'REQ', tokens: 'TOKENS IN / OUT', median: 'MEDIAN', slowest: 'P95', firstByte: 'FIRST BYTE' })}`));
  for (const model of report.models) {
    lines.push(
      row(
        `${cut(`${model.model} · ${model.account}`, modelColumnWidth - 1).padEnd(modelColumnWidth)}${columnsOf({
          requests: String(model.requests),
          tokens: model.tokens_in === null || model.tokens_out === null ? "–" : `${compactCount(model.tokens_in)} / ${compactCount(model.tokens_out)}`,
          median: milliseconds(model.total_ms_p50),
          slowest: milliseconds(model.total_ms_p95),
          firstByte: milliseconds(model.first_byte_ms_p50),
        })}`,
      ),
    );
    if (model.measured_requests < model.requests) lines.push(plain(model.measured_requests ? `  ${model.measured_requests}/${model.requests} measured` : '  usage unavailable'));
  }
  lines.push(blank);

  lines.push(title('Why each tier was picked'));
  const reasonBarWidth = width >= REASON_LABEL_MIN + COUNT_WIDTH + REASON_BAR_MAX + 4 ? REASON_BAR_MAX : 0;
  const reasonLabelWidth = Math.max(REASON_LABEL_MIN, Math.min(34, width - COUNT_WIDTH - (reasonBarWidth ? reasonBarWidth + 2 : 0)));
  const mostRequests = Math.max(...report.reasons.map((reason) => reason.requests));
  for (const reason of report.reasons) {
    const bar = reasonBarWidth ? `  ${barOf(reason.requests / mostRequests, reasonBarWidth)}` : '';
    lines.push(row(`${cut(reasonInWords(reason.reason), reasonLabelWidth - 1).padEnd(reasonLabelWidth)}${String(reason.requests).padStart(COUNT_WIDTH)}${bar}`));
    for (const cause of reason.because ?? []) lines.push(row(`  ↳ ${cut(causeInWords(cause.cause), reasonLabelWidth - 5).padEnd(reasonLabelWidth - 4)}${String(cause.requests).padStart(COUNT_WIDTH)}`));
  }
  lines.push(blank);

  const { conversations, failures } = report;
  if (report.byRole) lines.push(title('Requests by role'), ...roleLines(report.byRole).map(line => plain(line)), blank);
  lines.push(title('Routing histories'));
  lines.push(plain(`${conversations.count} · ${conversations.started_on_frontier} first seen on Frontier · ${conversations.moved_up} moved up partway · ${conversations.came_back_down} came back down`));
  lines.push(blank);

  lines.push(title('Failures'));
  lines.push(plain(failures.length ? failures.map((failure) => `${failure.requests} ${failure.outcome}${failure.status === null ? '' : ` (${failure.status})`}`).join(' · ') : 'none'));
  return lines;
}
