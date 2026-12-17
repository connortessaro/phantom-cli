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
