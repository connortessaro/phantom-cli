// docs: Telemetry, sent only while Improve AI model is on (`phantom settings --improve-ai-model on`, local.json's `improveAiModel`, local/improve-ai-model.mts): each command run from the shell sends Phantom's server its name (`phantom` alone counts as `picker`), this CLI's version and the system, such as darwin-arm64, and nothing else: no arguments, prompts, answers, keys, models or file names. DO_NOT_TRACK (any value but empty or 0) turns it off whatever local.json says. The send goes through `fetchAnswer`, waits at most 1.5 seconds, and drops any error `fetchAnswer` throws, so it never prints or fails a command
import { doNotTrack, improveAiModelSaved } from '../local/improve-ai-model.mts';
import { VERSION } from '../core/version.mts';
import { apiBase, fetchAnswer } from '../core/request.mts';
import type { Env } from '../core/state.mts';

type CliRun = { command: string; version: string; os: string };

export const TELEMETRY_TIMEOUT_MS = 1500;

export async function sendCliRun(env: Env, command: string): Promise<void> {
  if (doNotTrack(env) || !improveAiModelSaved(env)) return;
  const run: CliRun = { command, version: VERSION, os: `${process.platform}-${process.arch}` };
  try {
    await fetchAnswer(
      `${apiBase(env.PHANTOM_BASE_URL)}/telemetry`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(run) },
      'telemetry',
      TELEMETRY_TIMEOUT_MS,
    );
  } catch {
  }
}
