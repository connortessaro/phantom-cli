// docs: A copy of web/lib/agent-headers.ts for phantom on this computer: whether one of a coding agent's helper agents sent the request, and which session it belongs to. Keeps nothing. The CLI can't import from web/, so change both together; test/local/agent-headers-copy.test.ts fails when they differ

/**
 * Codex's helper kinds that carry delegated work. Other kinds (`compact`,
 * `memory_consolidation`) are upkeep and route as usual. The list matches
 * `SUBAGENT_WORK_KINDS` in Switchyard's `crates/protocol/src/metadata.rs` at
 * the pinned commit.
 */
const CODEX_HELPER_KINDS = ['collab_spawn', 'thread_spawn', 'review'];

/**
 * True when a coding agent's helper sent the request: a side job such as
 * Claude Code's Explore agent, not the person's main task. Follows
 * Switchyard's `parse_sub_agent` and `claude_lineage`.
 */
export function isHelperAgent(headers: Headers): boolean {
  // Claude Code sends this only from helper agents, never from the main agent.
  if (headers.get('x-claude-code-agent-id')?.trim()) return true;
  // OpenCode names the session that started a subagent only on that subagent's requests. Seen from
  // OpenCode 2.4.3's explore agent; OpenCode's docs don't describe its headers.
  if (headers.get('x-opencode-parent-session-id')?.trim()) return true;
  const codex = codexTurn(headers);
  const kind = text(codex.subagent_kind) ?? text(headers.get('x-openai-subagent'));
  if (kind) return CODEX_HELPER_KINDS.includes(kind);
  const parent = text(codex.parent_thread_id) ?? text(headers.get('x-codex-parent-thread-id'));
  return codex.thread_source === 'subagent' && parent !== null;
}

export function agentSession(headers: Headers): string | null {
  return text(headers.get('x-phantom-session')) ?? text(headers.get('x-claude-code-session-id')) ?? text(headers.get('x-opencode-session'));
}

function codexTurn(headers: Headers): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(headers.get('x-codex-turn-metadata') ?? '');
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
