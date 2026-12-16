#!/usr/bin/env node
// docs: The `phantom` program: runs `run()` (cli/run.mts) with the process's arguments and exits with its code, and exports the parts other packages may import (VERSION, the errors, `run`, the help text and environment variable list)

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
    process.exit(code);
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

