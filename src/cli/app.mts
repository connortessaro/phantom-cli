import type { Env } from '../core/state.mts';
import type { RunCommand } from '../core/helpers.mts';
import type { Agent } from '../agents/command.mts';
import type { Tab } from '../workspace/state.mts';

type OpenSettings = (env: Env, runCommand: RunCommand, initialTab?: Tab, agent?: Agent) => Promise<{ type: 'exit' | 'agent'; code: number }>;

// Node refuses .tsx files (ERR_UNKNOWN_FILE_EXTENSION), so a static import would stop every command under Node; only Bun loads the workspace.
export const openWorkspace: OpenSettings = async (env, runCommand, initialTab = 'agent', agent) =>
  (await import('../workspace/workspace.tsx')).openWorkspace(env, runCommand, initialTab, agent);
