import type { Agent } from '../agents/command.mts';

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
  const pi = headers.get('x-phantom-pi-process');
  if (pi !== null && pi !== 'main') return true;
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
  return text(headers.get('x-phantom-session')) ?? text(headers.get('x-claude-code-session-id'))
    ?? openCodeSession(headers) ?? text(headers.get('x-opencode-session'));
}

function openCodeSession(headers: Headers): string | null {
  return identifier(headers.get('x-opencode-session-id'));
}

function identifier(value: string | null): string | null {
  return value && /^[\w-]{1,128}$/.test(value) ? value : null;
}

export type OpenCodeRequestKind = 'primary' | 'title' | 'compaction' | 'generate';
export type RequestKind = OpenCodeRequestKind | 'side' | 'unknown';

export function openCodeRequestKind(headers: Headers): OpenCodeRequestKind | undefined {
  const kind = headers.get('x-phantom-opencode-request-kind');
  if (kind === 'primary' || kind === 'title' || kind === 'compaction' || kind === 'generate') return kind;
}

export function openCodeCheckExit(headers: Headers) {
  const match = /^([\w-]{1,128}):(0|[1-9]\d{0,2})$/.exec(headers.get('x-phantom-opencode-check-exit') ?? '');
  if (match && Number(match[2]) <= 255) return { id: match[1], code: Number(match[2]) };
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

export function codexRequestKind(headers: Headers, version?: string): 'title' | 'compaction' | 'side' | 'unknown' | undefined {
  const turn = codexTurn(headers);
  const source = turn.thread_source;
  if (source !== 'thread_title' && source !== 'tui_side_chat' && turn.request_kind !== 'compaction') return;
  const thread = identifier(headers.get('thread-id'));
  if (version !== '0.179.0' || !thread || thread !== turn.thread_id || thread !== turn.session_id
    || thread !== headers.get('session-id') || headers.has('x-openai-subagent') || headers.has('x-codex-parent-thread-id')
    || turn.subagent_kind != null || turn.parent_thread_id != null) return 'unknown';
  if (source === 'thread_title') return turn.request_kind === 'turn' ? 'title' : 'unknown';
  if (source === 'tui_side_chat') {
    const parent = typeof turn.forked_from_thread_id === 'string' && identifier(turn.forked_from_thread_id);
    if (!parent || parent === thread) return 'unknown';
    if (turn.request_kind === 'turn') return 'side';
  }
  return turn.request_kind === 'compaction' && (source === 'user' || source === 'tui_side_chat') ? 'compaction' : 'unknown';
}

export type WorkerName = 'Main' | 'Helpers' | `Agent ${number}`;

export function auxiliaryKind(agent: Agent | undefined, worker: WorkerName, headers: Headers, version?: string) {
  if (agent === 'codex' && worker === 'Main') return codexRequestKind(headers, version);
  if (agent !== 'pi' || worker === 'Helpers') return;
  const phase = headers.get('x-phantom-pi-phase');
  if (phase !== null) return version === '1.7.0' && phase === 'compaction' ? 'compaction' : 'unknown';
}

export type RequestOrigin =
  | { role: 'worker'; worker: number }
  | { role: 'main' | 'helper' | Exclude<RequestKind, 'primary'>; worker?: never };

export const maximumWorkers = 64;

export function requestOrigin(worker: WorkerName, kind?: RequestKind): RequestOrigin {
  if (kind && kind !== 'primary') return { role: kind };
  if (worker === 'Main') return { role: 'main' };
  if (worker === 'Helpers') return { role: 'helper' };
  return { role: 'worker', worker: Number(worker.slice('Agent '.length)) };
}

function codexWorker(headers: Headers, version?: string): string | null {
  if (version !== '0.179.0') return null;
  const turn = codexTurn(headers);
  const thread = identifier(text(turn.thread_id));
  const parent = identifier(text(turn.parent_thread_id));
  if (turn.thread_source !== 'subagent' || turn.subagent_kind !== 'thread_spawn'
    || headers.get('x-openai-subagent') !== 'collab_spawn' || !thread || !parent || thread === parent
    || headers.get('thread-id') !== thread || headers.get('x-codex-parent-thread-id') !== parent
    || !text(turn.session_id) || headers.get('session-id') !== turn.session_id) return null;
  return thread;
}

function openCodeWorker(headers: Headers): string | null {
  const session = openCodeSession(headers);
  const parent = identifier(headers.get('x-opencode-parent-session-id'));
  return session && parent && session !== parent ? session : null;
}

export const piWorkerId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function claudeWorker(headers: Headers, version?: string): string | null {
  const session = headers.get('x-claude-code-session-id');
  const worker = headers.get('x-claude-code-agent-id');
  if (version !== '2.1.353' || !session || !worker || !/^a[0-9a-f]{16}$/.test(worker)
    || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(session)) return null;
  return session + ':' + worker;
}

type WorkerLaunch = { agent?: Agent; codexVersion?: string; independent?: boolean; opencode?: 'default' | 'edit-signals' };

export function createWorkerResolver({ agent, codexVersion, independent, opencode }: WorkerLaunch = {}) {
  const workers = new Map<string, WorkerName>();
  return (headers: Headers, version?: string): WorkerName => {
    const pi = headers.get('x-phantom-pi-process');
    const claude = headers.has('x-claude-code-agent-id');
    let thread: string | null = null;
    if (agent === 'pi' || claude || pi !== null) {
      if ((claude && pi !== null) || headers.has('x-opencode-parent-session-id')
        || headers.has('x-openai-subagent') || headers.has('x-codex-turn-metadata')
        || headers.has('x-codex-parent-thread-id')) return 'Helpers';
      if (agent === 'pi' && pi === 'main') return 'Main';
      if (!independent) return 'Helpers';
      if (agent === 'claude' && claude) thread = claudeWorker(headers, version);
      if (agent === 'pi' && pi && version === '1.7.0' && piWorkerId.test(pi)) thread = pi;
    } else if (!isHelperAgent(headers)) return 'Main';
    else if (agent === 'opencode' || (!agent && opencode)) thread = openCodeWorker(headers);
    else if (agent === 'codex') thread = codexWorker(headers, codexVersion);
    if (!thread) return 'Helpers';
    const known = workers.get(thread);
    if (known) return known;
    if (workers.size >= maximumWorkers) return 'Helpers';
    const alias: WorkerName = `Agent ${workers.size + 1}`;
    workers.set(thread, alias);
    return alias;
  };
}
