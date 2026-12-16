// docs: `phantom replay`: runs the saved traces through this CLI's own tier decision (decide.mts) again, once with the settings each was recorded with (the self-check) and once with changed settings (--sensitivity, --max-move-up-tokens), with no model call. Each replayed pick that isn't a helper's asks Phantom AI for its tier like `phantom pi` does, on the Phantom key: one POST /v1/tier per traced request in each of the two passes, with the trace's messages, which Phantom AI doesn't keep. It stops at the first one Phantom AI doesn't answer. It reads the Gateway's public model list once a run when a task has an image and a tier's Gateway model isn't in models.dev's catalog, to know which models read images, and it reports which requests change tier and the Frontier share before and after
import { randomBytes } from 'node:crypto';
import type { Env } from '../core/state.mts';
import { die } from '../core/errors.mts';
import { apiBase } from '../core/request.mts';
import { phantomKeyNotice, resolveApiKey } from '../agents/phantom-key.mts';
import { readLocalConfig, type LocalConfig, type Sensitivity, type Tier } from './config.mts';
import { imageReadersFor } from './models.mts';
import { askPhantomForTier, phantomPicker, type AskForTier, type Picker, type TierPick } from './decide.mts';
import { readTraces, tracesFolder, type TraceLine } from './traces.mts';

type Pick = { tier: Tier; reason: string };

export type ReplayReport = {
  since: string | null;
  traces: number;
  warm_up: number;
  skipped: number;
  from: string | null;
  to: string | null;
  settings: { sensitivity: Sensitivity | null; max_move_up_tokens: number };
  recorded: { sensitivity: Sensitivity[] };
  self_check: { differ: number; ids: string[] };
  frontier: { live: number; as_recorded: number; with_changes: number };
  changed: { id: string; at: string; run: string; conversation: string | null; before: Pick; after: Pick }[];
};

function accountsToday(env: Env): LocalConfig['accounts'] {
  try {
    return readLocalConfig(env).accounts;
  } catch {
    return {};
  }
}

export async function replay(opts: { env: Env; since: Date | null; sensitivity: Sensitivity | null; maxMoveUpTokens: number; warn: (line: string) => void }): Promise<ReplayReport> {
  const { env } = opts;
  const phantomKey = resolveApiKey(env);
  if (!phantomKey) die('phantom replay asks Phantom AI for each tier again, so it needs a Phantom key. Run phantom login, or set PHANTOM_API_KEY.', 'replay_no_key');
  const notice = phantomKeyNotice(env, phantomKey);
  if (notice) opts.warn(notice);
  const askPhantom = askPhantomForTier(phantomKey.key, apiBase(env.PHANTOM_BASE_URL));
  let firstFailure: unknown = null;
  const askForTier: AskForTier = async (...question) => {
    try {
      return await askPhantom(...question);
    } catch (err) {
      firstFailure ??= err;
      throw err;
    }
  };
  const replayId = randomBytes(4).toString('hex');
  const pickers = new Map<string, { asRecorded: Picker; withChanges: Picker }>();
  const accounts = accountsToday(env);
  const report: ReplayReport = {
    since: opts.since?.toISOString() ?? null,
    traces: 0,
    warm_up: 0,
    skipped: 0,
    from: null,
    to: null,
    settings: { sensitivity: opts.sensitivity, max_move_up_tokens: opts.maxMoveUpTokens },
    recorded: { sensitivity: [] },
    self_check: { differ: 0, ids: [] },
    frontier: { live: 0, as_recorded: 0, with_changes: 0 },
    changed: [],
  };

  for await (const trace of readTraces(env, opts.since, () => report.skipped++)) {
    let run = pickers.get(trace.run);
    if (!run) {
      const imageReaders = imageReadersFor({ tiers: trace.tiers, accounts }, env);
      run = {
        asRecorded: phantomPicker({ askForTier, warn: opts.warn, sensitivity: trace.sensitivity, imageReaders }),
        withChanges: phantomPicker({ askForTier, warn: opts.warn, sensitivity: opts.sensitivity ?? trace.sensitivity, maxMoveUpTokens: opts.maxMoveUpTokens, imageReaders }),
      };
      pickers.set(trace.run, run);
    }
    const live: Pick = { tier: trace.decision.picked, reason: trace.decision.reason };
    const asRecorded = await pickAgain(run.asRecorded, `${replayId}/recorded`, trace, live);
    const withChanges = await pickAgain(run.withChanges, `${replayId}/changed`, trace, live);
    if (firstFailure) throw firstFailure;
    if (opts.since && new Date(trace.at) < opts.since) {
      report.warm_up++;
      continue;
    }

    report.traces++;
    if (report.from === null || trace.at < report.from) report.from = trace.at;
    if (report.to === null || trace.at > report.to) report.to = trace.at;
    if (!report.recorded.sensitivity.includes(trace.sensitivity)) report.recorded.sensitivity.push(trace.sensitivity);
    if (asRecorded.tier !== live.tier || asRecorded.reason !== live.reason) {
      report.self_check.differ++;
      report.self_check.ids.push(trace.id);
    }
    if (live.tier === 'frontier') report.frontier.live++;
    if (asRecorded.tier === 'frontier') report.frontier.as_recorded++;
    if (withChanges.tier === 'frontier') report.frontier.with_changes++;
    if (withChanges.tier !== asRecorded.tier) {
      report.changed.push({ id: trace.id, at: trace.at, run: trace.run, conversation: trace.conversation, before: asRecorded, after: withChanges });
    }
  }
  return report;
}

async function pickAgain(picker: Picker, pass: string, trace: TraceLine, live: Pick): Promise<Pick> {
  if (live.reason === 'helper') return live;
  const session = new Headers({ 'x-phantom-session': `${pass}/${trace.run}/${trace.conversation ?? trace.id}` });
  const { tier, reason }: TierPick = await picker(session, (trace.request as { messages?: unknown } | null)?.messages);
  return { tier, reason };
}

export function replayText(r: ReplayReport, env: Env): string {
  if (!r.traces) {
    return `No traces saved${r.since ? ` since ${r.since.slice(0, 10)}` : ''} in ${tracesFolder(env)}. phantom replay reads traces, which are saved only while Improve AI model is on (phantom settings --improve-ai-model on).`;
  }
  const share = (n: number) => `${n} of ${r.traces} (${Math.round((n / r.traces) * 100)}%)`;
  const lines = [
    `Replayed ${r.traces} traced request${r.traces === 1 ? '' : 's'}, from ${r.from} to ${r.to}, through this CLI's tier decision, asking Phantom AI for each tier. No model was called.`,
    ...(r.warm_up ? [`${r.warm_up} earlier trace${r.warm_up === 1 ? '' : 's'} of the same runs went through first, uncounted, to set up their holds.`] : []),
    ...(r.skipped ? [`${r.skipped} line${r.skipped === 1 ? '' : 's'} in the trace files ${r.skipped === 1 ? 'was' : 'were'} cut off or not a whole trace, and ${r.skipped === 1 ? 'was' : 'were'} passed over.`] : []),
    `Settings: sensitivity ${r.settings.sensitivity ?? `as recorded (${r.recorded.sensitivity.join(', ')})`}, move-up limit ${r.settings.max_move_up_tokens.toLocaleString('en-US')} tokens.`,
    r.self_check.differ
      ? [
          `Self-check: with the recorded settings, ${r.self_check.differ} replayed pick${r.self_check.differ === 1 ? '' : 's'} differ from the live one${r.self_check.differ === 1 ? '' : 's'} (${r.self_check.ids.slice(0, 5).join(', ')}${r.self_check.differ > 5 ? ', ...' : ''}), so the replay isn't exact for those.`,
          "Likely causes: Phantom AI's router or this phantom changed since; earlier traces of the run missing (saved before traces were on, or deleted past the 2 GB cap), so its holds start empty;",
          'or a task idle over an hour between requests, which the router forgets live and the replay does not.',
        ].join('\n')
      : 'Self-check: with the recorded settings, every replayed pick matches the live one.',
    `Frontier: ${share(r.frontier.live)} live, ${share(r.frontier.as_recorded)} replayed as recorded, ${share(r.frontier.with_changes)} with these settings.`,
    r.changed.length ? `${r.changed.length} request${r.changed.length === 1 ? '' : 's'} change tier:` : 'No request changes tier.',
    ...r.changed.slice(0, 30).map((c) => `  ${c.at}  ${c.id}  ${c.conversation ?? '-'}  ${c.before.tier} (${c.before.reason}) -> ${c.after.tier} (${c.after.reason})`),
    ...(r.changed.length > 30 ? [`  and ${r.changed.length - 30} more; --json lists them all.`] : []),
  ];
  return lines.join('\n');
}
