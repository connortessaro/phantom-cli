// docs: Improve AI model, off unless `phantom settings --improve-ai-model on` (local.json's `improveAiModel`): while it is on, phantom saves each request's trace on this computer (traces.mts), uploads it with secrets removed (trace-upload.mts), and sends each command's name (cli/telemetry.mts). Turning it on records the moment in <state>/local/improve-ai-model.json (mode 600), so no trace written before it ever uploads; turning it off removes that file. DO_NOT_TRACK (any value but empty or 0) stops all sharing whatever local.json says. Also the text the flag and the Routing tab's confirm print, and `phantom settings shared-traces delete`, which asks Phantom's server to delete every trace this workspace shared (DELETE /improve-ai-model/traces on the Phantom key) and prints how many it deleted
import path from 'node:path';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { resolveApiKey } from '../agents/phantom-key.mts';
import { die } from '../core/errors.mts';
import { out, type CommandInput } from '../core/helpers.mts';
import { request } from '../core/request.mts';
import { stateDir, writePrivate, type Env } from '../core/state.mts';
import { localConfigPath, readLocalSettings } from './config.mts';

export const IMPROVE_AI_MODEL_TRACES_PATH = '/improve-ai-model/traces';

export const doNotTrack = (env: Env): boolean => Boolean(env.DO_NOT_TRACK) && env.DO_NOT_TRACK !== '0';

export function sharingStartedPath(env: Env): string {
  return path.join(stateDir(env), 'local', 'improve-ai-model.json');
}

export function readSharingStartedAt(env: Env): number | null {
  try {
    const saved: unknown = JSON.parse(readFileSync(sharingStartedPath(env), 'utf8'));
    const startedAt = (saved as { sharing_started_at?: unknown } | null)?.sharing_started_at;
    const moment = typeof startedAt === 'string' ? Date.parse(startedAt) : Number.NaN;
    return Number.isNaN(moment) ? null : moment;
  } catch {
    return null;
  }
}

export function recordSharingStarted(env: Env, now: Date = new Date()): void {
  writePrivate(env, sharingStartedPath(env), JSON.stringify({ sharing_started_at: now.toISOString() }) + '\n');
}

export function forgetSharingStarted(env: Env): void {
  rmSync(sharingStartedPath(env), { force: true });
}

export function improveAiModelSaved(env: Env): boolean {
  if (!existsSync(localConfigPath(env))) return false;
  try {
    return readLocalSettings(env).improveAiModel;
  } catch {
    return false;
  }
}

export const NEEDS_PHANTOM_SIGN_IN = 'Improve AI model shares traces under your Phantom sign-in, and there is none. Run phantom login, then turn it on again.';

export function improveAiModelText(on: boolean, tracesFolder: string): string {
  if (!on) {
    return [
      'Improve AI model off. phantom shares nothing more with Phantom AI, from now on, and the next phantom pi saves no prompts or answers.',
      'What you already shared stays on Phantom\'s servers for up to 90 days. Delete it now with phantom settings shared-traces delete.',
      `Traces saved on this computer stay in ${tracesFolder} until you delete them with rm -r ${tracesFolder}`,
    ].join('\n');
  }
  return [
    'Improve AI model on. From the next phantom pi, opencode, claude or codex, phantom shares with Phantom AI the full prompt and',
    'the full answer of every request: your messages, your code and tool output, and the model\'s reply. Keys and common token',
    'patterns are removed on this computer first. Requests on phantom:zdr or a ZDR model are never shared. Each command you run',
    'also sends its name, this CLI\'s version and your system. Phantom keeps what you share on its servers for 90 days and uses it',
    `to improve Phantom's routing and models. A copy stays on this computer, in ${tracesFolder}.`,
    'Turn it off with phantom settings --improve-ai-model off, and delete what you shared with phantom settings shared-traces delete.',
    'DO_NOT_TRACK=1 stops all sharing, whatever this setting says.',
  ].join('\n');
}

export async function sharedTracesCommand(input: CommandInput): Promise<number> {
  const { env, argv, io } = input;
  const words = argv.slice(2).filter((word) => !word.startsWith('-'));
  if (words.length !== 1 || words[0] !== 'delete') die('phantom settings shared-traces takes delete: phantom settings shared-traces delete.', 'config_usage');
  const phantomKey = resolveApiKey(env);
  if (!phantomKey) die('Deleting what you shared needs your Phantom sign-in. Run phantom login, then try again.', 'phantom_key_missing');
  const answer = await request<{ deleted_trace_count?: unknown }>('DELETE', IMPROVE_AI_MODEL_TRACES_PATH, phantomKey.key, undefined, env.PHANTOM_BASE_URL);
  const deletedTraceCount = answer.deleted_trace_count;
  if (typeof deletedTraceCount !== 'number') die('Phantom AI answered the delete in an unexpected format, so phantom cannot say what it deleted. Try again in a minute.', 'unexpected_answer');
  const stillOn = improveAiModelSaved(env);
  const lines = [
    `Deleted ${deletedTraceCount} shared ${deletedTraceCount === 1 ? 'trace' : 'traces'} from Phantom's servers.`,
    ...(stillOn ? ['Improve AI model is still on, so the next requests are shared again. Turn it off with phantom settings --improve-ai-model off.'] : []),
  ];
  out({ deleted_trace_count: deletedTraceCount, improve_ai_model: stillOn }, input.table, () => lines.join('\n'), io.stdout);
  return 0;
}
