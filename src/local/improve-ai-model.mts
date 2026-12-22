import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { savedPhantomKey } from '../agents/phantom-key.mts';
import { CLAIMS, ROUTING_NOTICE } from '../core/claims.mts';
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
      'Improve AI model is off. The CLI stops saving and uploading new traces. Uploads already in progress may finish.',
      ROUTING_NOTICE,
      `PHANTOM keeps shared traces for up to ${retentionDays} days. Delete them with phantom settings shared-traces delete.`,
      `Turning this off leaves existing local copies in ${tracesFolder}.`,
    ].join('\n');
  }
  return [
    'Improve AI model is on. Starting with your next agent, the CLI saves the full prompt and answer for each request, including code and tool output.',
    `The CLI filters keys and common token patterns before upload. PHANTOM keeps shared traces for up to ${retentionDays} days to improve routing and models.`,
    'The CLI also sends command names, CLI version and operating system. DO_NOT_TRACK=1 blocks trace uploads and command telemetry.',
    `The CLI still saves local copies in ${tracesFolder}.`,
    ROUTING_NOTICE,
    'Turn this off with phantom settings --improve-ai-model off. Delete shared traces with phantom settings shared-traces delete.',
  ].join('\n');
}

export function improveAiModelAsk(tracesFolder: string): string[] {
  return [
    ROUTING_NOTICE,
    `Share full prompts, code, tool output and replies to improve routing and models. PHANTOM keeps shared traces for up to ${retentionDays} days. The CLI filters keys and common token patterns before upload. It also sends command names, CLI version and operating system.`,
    `DO_NOT_TRACK=1 blocks these uploads. The CLI still saves local copies in ${tracesFolder}.`,
    'Turn this off in Settings. Delete shared traces with phantom settings shared-traces delete.',
  ];
}

export async function sharedTracesCommand(input: CommandInput): Promise<number> {
  const { env, argv, io } = input;
  const words = argv.slice(2).filter((word) => !word.startsWith('-'));
  if (words.length !== 1 || words[0] !== 'delete') die('phantom settings shared-traces takes delete: phantom settings shared-traces delete.', 'config_usage');
  const phantomKey = savedPhantomKey(env);
  if (!phantomKey) die('Deleting shared traces requires the PHANTOM key used to upload them. This computer has no saved key.', 'phantom_key_missing');
  const consent = readSharingConsent(env);
  if (consent && improveAiModelSaved(env)) recordSharingStarted(env, new Date(), consent.optInId);
  const answer = await request<{ deleted_trace_count?: unknown }>('DELETE', IMPROVE_AI_MODEL_TRACES_PATH, phantomKey, undefined, env.PHANTOM_BASE_URL);
  const deletedTraceCount = answer.deleted_trace_count;
  if (typeof deletedTraceCount !== 'number') die('PHANTOM answered the delete in an unexpected format, so phantom cannot say what it deleted. Try again in a minute.', 'unexpected_answer');
  const stillOn = improveAiModelSaved(env);
  const lines = [
    `Deleted ${deletedTraceCount} shared ${deletedTraceCount === 1 ? 'trace' : 'traces'} from this PHANTOM key's workspace.`,
    'Deleting shared traces leaves existing local copies in place.',
    ...(stillOn ? ['Improve AI model is still on. To prevent future uploads, run phantom settings --improve-ai-model off.'] : []),
  ];
  out({ deleted_trace_count: deletedTraceCount, improve_ai_model: stillOn }, input.table, () => lines.join('\n'), io.stdout);
  return 0;
}
