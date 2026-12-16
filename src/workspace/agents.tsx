// docs: The Agents tab of the settings workspace: pi, OpenCode, Claude Code and Codex, whether each is installed, and that phantom routes them on this computer once local.json is saved. Before that, and when local.json does not read, Enter does not start one. A coding agent found on PATH is listed under them, and Enter leaves it there
import { Box, Text } from './colors.tsx';
import type { AgentRow } from './data.mts';
import { Table } from './parts.tsx';

export function routeCell(agent: AgentRow, problem: string | null): string {
  if (!agent.starts) return 'found on this computer';
  if (agent.routesHere) return 'on this computer, on your accounts';
  if (problem) return 'local.json does not read';
  return 'set up routing in Settings first';
}

export function AgentsTab({ agents, problem, focused, width }: { agents: AgentRow[]; problem: string | null; focused: string | null; width: number }) {
  return (
    <Box flexDirection="column">
      <Table
        width={width}
        rows={agents}
        keyOf={(a) => a.agent}
        focused={focused}
        columns={[
          { head: 'agent', cell: (a) => a.name },
          { head: 'installed', cell: (a) => (a.installed ? '✓ installed' : '– not found'), color: (a) => (a.installed ? 'good' : undefined) },
          { head: 'routes', cell: (a) => routeCell(a, problem) },
        ]}
      />
      <Text color="muted">{'\n'}  Enter starts an agent phantom routes. One it only found stays in the list.</Text>
    </Box>
  );
}
