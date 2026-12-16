// docs: Coding agents phantom looks up by command name each time the picker or the Agents tab opens. pi, OpenCode, Claude Code and Codex are the ones it can start. The others are listed when their command is on PATH, so a newly installed agent shows up with no setup, and Enter does not start one phantom cannot route
import { AGENTS, ROUTES_HERE, type Agent } from './command.mts';

export type LookedUpAgent = {
  id: string;
  name: string;
  bin: string;
  starts: boolean;
};

const ALSO_ON_PATH: readonly LookedUpAgent[] = [
  { id: 'gemini', name: 'Gemini CLI', bin: 'gemini', starts: false },
  { id: 'goose', name: 'Goose', bin: 'goose', starts: false },
  { id: 'droid', name: 'Droid', bin: 'droid', starts: false },
  { id: 'copilot', name: 'GitHub Copilot', bin: 'copilot', starts: false },
];

export const AGENTS_LOOKED_UP: readonly LookedUpAgent[] = [
  ...ROUTES_HERE.map((id) => ({ id, name: AGENTS[id].name, bin: AGENTS[id].bin, starts: true })),
  ...ALSO_ON_PATH,
];

export function isRoutedAgent(id: string): id is Agent {
  return (ROUTES_HERE as readonly string[]).includes(id);
}

export function agentsLookedUp(installed: (bin: string) => boolean): { start: LookedUpAgent[]; found: LookedUpAgent[] } {
  const present = (agent: LookedUpAgent) => installed(agent.bin);
  return {
    start: AGENTS_LOOKED_UP.filter((agent) => agent.starts && present(agent)),
    found: AGENTS_LOOKED_UP.filter((agent) => !agent.starts && present(agent)),
  };
}
