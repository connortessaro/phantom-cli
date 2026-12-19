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

export type WorkerName = 'Main' | 'Helpers' | `Agent ${number}`;

export function createWorkerResolver(codexVersion?: string) {
  const workers = new Map<string, WorkerName>();
  return (headers: Headers): WorkerName => {
    if (!isHelperAgent(headers)) return 'Main';
    if (codexVersion !== '0.179.0') return 'Helpers';
    const turn = codexTurn(headers);
    const thread = text(turn.thread_id);
    const parent = text(turn.parent_thread_id);
    if (turn.thread_source !== 'subagent' || turn.subagent_kind !== 'thread_spawn'
      || headers.get('x-openai-subagent') !== 'collab_spawn' || !thread || !parent || thread === parent
      || !/^[\w-]{1,128}$/.test(thread) || !/^[\w-]{1,128}$/.test(parent)
      || headers.get('thread-id') !== thread || headers.get('x-codex-parent-thread-id') !== parent
      || !text(turn.session_id) || headers.get('session-id') !== turn.session_id) return 'Helpers';
    const known = workers.get(thread);
    if (known) return known;
    if (workers.size >= 64) return 'Helpers';
    const alias: WorkerName = `Agent ${workers.size + 1}`;
    workers.set(thread, alias);
    return alias;
  };
}
