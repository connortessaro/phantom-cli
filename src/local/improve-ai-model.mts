import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { savedPhantomKey } from '../agents/phantom-key.mts';
import { CLAIMS } from '../core/claims.mts';
import { die } from '../core/errors.mts';
import { out, type CommandInput } from '../core/helpers.mts';
import { request } from '../core/request.mts';
import { stateDir, writePrivate, type Env } from '../core/state.mts';
import { localConfigPath, parseLocalSettings } from './config.mts';

export const IMPROVE_AI_MODEL_TRACES_PATH = '/improve-ai-model/traces';

export const doNotTrack = (env: Env): boolean => Boolean(env.DO_NOT_TRACK) && env.DO_NOT_TRACK !== '0';

export function sharingStartedPath(env: Env): string {
  return path.join(stateDir(env), 'local', 'improve-ai-model.json');
}

export function readSharingConsent(env: Env): { id: string; optInId: string; startedAt: number } | null {
  try {
    const saved: { sharing_started_at?: unknown; consent_id?: unknown; opt_in_id?: unknown } = JSON.parse(readFileSync(sharingStartedPath(env), 'utf8'));
    if (typeof saved.sharing_started_at !== 'string') return null;
    const startedAt = Date.parse(saved.sharing_started_at);
    const id = saved.consent_id === undefined ? saved.sharing_started_at : saved.consent_id;
    const optInId = saved.opt_in_id === undefined ? id : saved.opt_in_id;
    if (!Number.isFinite(startedAt) || typeof id !== 'string' || !id) return null;
    if (typeof optInId !== 'string' || !optInId) return null;
    return { id, optInId, startedAt };
  } catch {
    return null;
  }
}

export function readSharingStartedAt(env: Env): number | null {
  return readSharingConsent(env)?.startedAt ?? null;
}

export function recordSharingStarted(env: Env, now: Date = new Date(), optInId?: string): void {
  const marker = { sharing_started_at: now.toISOString(), consent_id: randomUUID(), opt_in_id: optInId };
  writePrivate(env, sharingStartedPath(env), JSON.stringify(marker) + '\n');
}

export function tracePermissionForRun(env: Env): () => boolean {
  if (!improveAiModelSaved(env)) return () => false;
  if (!readSharingConsent(env)) recordSharingStarted(env);
  const optInId = readSharingConsent(env)?.optInId;
  return () => Boolean(optInId) && improveAiModelSaved(env) && readSharingConsent(env)?.optInId === optInId;
}

export function forgetSharingStarted(env: Env): void {
  rmSync(sharingStartedPath(env), { force: true });
}

export function improveAiModelSaved(env: Env): boolean {
  try {
    const file = localConfigPath(env);
    return parseLocalSettings(readFileSync(file, 'utf8'), file).improveAiModel;
  } catch {
    return false;
  }
}

const { retentionDays } = CLAIMS.improveAiModel;

export function improveAiModelText(on: boolean, tracesFolder: string): string {
  if (!on) {
    return [
      'Improve AI model off. phantom shares nothing more with PHANTOM, from now on, and the next phantom pi saves no prompts or answers.',
      `What you already shared stays on PHANTOM's servers for up to ${retentionDays} days. Delete it now with phantom settings shared-traces delete.`,
      `Traces saved on this computer stay in ${tracesFolder} until you delete them with rm -r ${tracesFolder}`,
    ].join('\n');
  }
  return [
    'Improve AI model on. From the next phantom pi, opencode, claude or codex, phantom shares with PHANTOM the full prompt and',
    'the full answer of every request: your messages, your code and tool output, and the model\'s reply. Keys and common token',
    'patterns are removed on this computer first. Each command you run also sends its name, this CLI\'s version and your system.',
    `PHANTOM keeps what you share on its servers for ${retentionDays} days and uses it to improve PHANTOM's routing and models.`,
    `A copy stays on this computer, in ${tracesFolder}.`,
    'Turn it off with phantom settings --improve-ai-model off, and delete what you shared with phantom settings shared-traces delete.',
    'DO_NOT_TRACK=1 stops all sharing, whatever this setting says.',
  ].join('\n');
}

export function improveAiModelAsk(tracesFolder: string): string[] {
  return [
    "PHANTOM would share the full prompt and answer of every request your agents make: your messages, code, tool output and the model's reply. Keys and common token patterns are removed on this computer first.",
    `PHANTOM keeps it for ${retentionDays} days to improve its routing and models. Each command also sends its name, this CLI's version and your system. A copy stays in ${tracesFolder}.`,
    'Turn it off any time in Settings or with phantom settings --improve-ai-model off. Delete what you shared with phantom settings shared-traces delete. DO_NOT_TRACK=1 stops all sharing.',
  ];
}

export async function sharedTracesCommand(input: CommandInput): Promise<number> {
  const { env, argv, io } = input;
  const words = argv.slice(2).filter((word) => !word.startsWith('-'));
  if (words.length !== 1 || words[0] !== 'delete') die('phantom settings shared-traces takes delete: phantom settings shared-traces delete.', 'config_usage');
  const phantomKey = savedPhantomKey(env);
  if (!phantomKey) die('This computer has no PHANTOM key, so it has shared nothing to delete.', 'phantom_key_missing');
  const consent = readSharingConsent(env);
  if (consent && improveAiModelSaved(env)) recordSharingStarted(env, new Date(), consent.optInId);
  const answer = await request<{ deleted_trace_count?: unknown }>('DELETE', IMPROVE_AI_MODEL_TRACES_PATH, phantomKey, undefined, env.PHANTOM_BASE_URL);
  const deletedTraceCount = answer.deleted_trace_count;
  if (typeof deletedTraceCount !== 'number') die('PHANTOM answered the delete in an unexpected format, so phantom cannot say what it deleted. Try again in a minute.', 'unexpected_answer');
  const stillOn = improveAiModelSaved(env);
  const lines = [
    `Deleted ${deletedTraceCount} shared ${deletedTraceCount === 1 ? 'trace' : 'traces'} from PHANTOM's servers.`,
    ...(stillOn ? ['Improve AI model is still on, so the next requests are shared again. Turn it off with phantom settings --improve-ai-model off.'] : []),
  ];
  out({ deleted_trace_count: deletedTraceCount, improve_ai_model: stillOn }, input.table, () => lines.join('\n'), io.stdout);
  return 0;
}
