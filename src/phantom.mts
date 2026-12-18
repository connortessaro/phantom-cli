#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { run } from './cli/run.mts';

export { VERSION } from './core/version.mts';
export { PhantomApiError, CliError, die } from './core/errors.mts';
export type { Env } from './core/state.mts';
export { ENV_VARS, HELP } from './cli/help.mts';
export type { EnvVar } from './cli/help.mts';
export { run } from './cli/run.mts';

export async function main(): Promise<void> {
  const code = await run();
  if (code !== 0) {
    process.exitCode = code;
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  // Compare real paths, so a run through a symlink (like /tmp on macOS) counts.
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  void main();
}

