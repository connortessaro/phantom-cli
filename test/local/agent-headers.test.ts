import { describe, it, expect } from 'vitest';
import { agentSession, codexRequestKind, isHelperAgent } from '../../src/local/agent-headers.mts';

const codexTurn = (metadata: unknown) => ({ 'x-codex-turn-metadata': JSON.stringify(metadata) });

describe('agent headers', () => {
  it('recognizes Codex auxiliary work only with matching version, source, thread and session', () => {
    const side = { thread_source: 'tui_side_chat', request_kind: 'turn', thread_id: 'side', session_id: 'side', forked_from_thread_id: 'root' };
    const headers = (changes: object = {}, extra: Record<string, string> = {}) => new Headers({
      'thread-id': 'side', 'session-id': 'side', ...codexTurn({ ...side, ...changes }), ...extra,
    });
    const kind = (changes: object, extra?: Record<string, string>) => codexRequestKind(headers(changes, extra), '0.179.0');
    expect(kind({})).toBe('side');
    expect(kind({ thread_source: 'user' })).toBeUndefined();
    expect(kind({ thread_source: 'thread_title', forked_from_thread_id: undefined })).toBe('title');
    expect(kind({ thread_source: 'user', request_kind: 'compaction' })).toBe('compaction');
    expect(kind({ request_kind: 'compaction' })).toBe('compaction');
    expect(codexRequestKind(headers(), '0.180.0')).toBe('unknown');
    expect(codexRequestKind(headers())).toBe('unknown');
    for (const changes of [
      { session_id: 'other' }, { thread_id: 'other' }, { forked_from_thread_id: 'side' },
      { forked_from_thread_id: null }, { forked_from_thread_id: 'a'.repeat(129) },
      { subagent_kind: 'review' }, { parent_thread_id: 'root' }, { request_kind: 'unrecognized' },
      { thread_source: 'thread_title', request_kind: 'compaction' }, { thread_source: 'future', request_kind: 'compaction' },
    ]) expect(kind(changes)).toBe('unknown');
    for (const name of ['thread-id','session-id','x-openai-subagent','x-codex-parent-thread-id']) {
      expect(kind({}, { [name]: 'other' })).toBe('unknown');
    }
  });
  const helper = (entries: Record<string, string>) => isHelperAgent(new Headers(entries));

  it('treats only an explicit Pi main marker as a parent among Pi requests', () => {
    expect(helper({ 'x-phantom-pi-process': 'main' })).toBe(false);
    for (const value of ['unknown', '', '01234567-890a-4bcd-9876-543210fedcba']) {
      expect(helper({ 'x-phantom-pi-process': value })).toBe(true);
    }
  });

  describe('isHelperAgent: Claude Code', () => {
    it('reads x-claude-code-agent-id as a helper: Claude Code sends it only from helper agents', () => {
      expect(helper({ 'x-claude-code-session-id': 'session-1', 'x-claude-code-agent-id': 'agent-1' })).toBe(true);
    });

    it('reads the main agent, which sends only its session id, as no helper', () => {
      expect(helper({ 'x-claude-code-session-id': 'session-1' })).toBe(false);
    });

    it('reads a blank agent id as no helper', () => {
      expect(helper({ 'x-claude-code-agent-id': '  ' })).toBe(false);
    });
  });

  describe('isHelperAgent: Codex', () => {
    it.each(['collab_spawn', 'thread_spawn', 'review'])('reads the work kind %s as a helper', (kind) => {
      expect(helper(codexTurn({ subagent_kind: kind }))).toBe(true);
      expect(helper({ 'x-openai-subagent': kind })).toBe(true);
    });

    it.each(['compact', 'memory_consolidation'])('reads the upkeep kind %s as no helper: it routes as usual', (kind) => {
      expect(helper(codexTurn({ subagent_kind: kind }))).toBe(false);
      expect(helper({ 'x-openai-subagent': kind })).toBe(false);
    });

    it("lets the turn metadata's kind win over x-openai-subagent", () => {
      expect(helper({ ...codexTurn({ subagent_kind: 'compact' }), 'x-openai-subagent': 'review' })).toBe(false);
    });

    it('reads a child thread with no kind as a helper, but only with a parent thread', () => {
      expect(helper(codexTurn({ thread_source: 'subagent', parent_thread_id: 'thread-0' }))).toBe(true);
      expect(helper({ ...codexTurn({ thread_source: 'subagent' }), 'x-codex-parent-thread-id': 'thread-0' })).toBe(true);
      expect(helper(codexTurn({ thread_source: 'subagent' }))).toBe(false);
      expect(helper(codexTurn({ parent_thread_id: 'thread-0' }))).toBe(false);
    });

    it('reads turn metadata that is not a JSON object as no helper', () => {
      expect(helper({ 'x-codex-turn-metadata': '{' })).toBe(false);
      expect(helper({ 'x-codex-turn-metadata': '"collab_spawn"' })).toBe(false);
      expect(helper({ 'x-codex-turn-metadata': 'null' })).toBe(false);
      expect(helper(codexTurn({ subagent_kind: 7 }))).toBe(false);
    });

    it('reads values in the turn metadata trimmed, and a blank one as missing', () => {
      expect(helper(codexTurn({ subagent_kind: ' review ' }))).toBe(true);
      expect(helper(codexTurn({ subagent_kind: ' ', thread_source: 'subagent', parent_thread_id: 'thread-0' }))).toBe(true);
      expect(helper(codexTurn({ thread_source: 'subagent', parent_thread_id: '  ' }))).toBe(false);
    });
  });

  describe('isHelperAgent: OpenCode', () => {
    it("reads x-opencode-parent-session-id as a helper: OpenCode sends it only from a subagent's child session", () => {
      expect(helper({ 'x-opencode-session': 'ses_1', 'x-opencode-session-id': 'ses_2', 'x-opencode-parent-session-id': 'ses_1' })).toBe(true);
    });

    it('reads the main agent, which sends only its session ids, as no helper', () => {
      expect(helper({ 'x-opencode-session': 'ses_1', 'x-opencode-session-id': 'ses_1', 'x-session-affinity': 'ses_1' })).toBe(false);
    });

    it('reads a blank parent session as no helper', () => {
      expect(helper({ 'x-opencode-parent-session-id': ' ' })).toBe(false);
    });
  });

  describe('isHelperAgent: anything else', () => {
    it('reads a request with none of these headers as no helper', () => {
      expect(helper({})).toBe(false);
      expect(helper({ 'x-phantom-session': 'refund-bug' })).toBe(false);
    });
  });

  describe('agentSession', () => {
    const session = (entries: Record<string, string>) => agentSession(new Headers(entries));

    it('uses x-phantom-session when the caller names a session', () => {
      expect(session({ 'x-phantom-session': 'refund-bug', 'x-claude-code-session-id': 'claude-1' })).toBe('refund-bug');
    });

    it("uses Claude Code's own session id when x-phantom-session is missing or blank", () => {
      expect(session({ 'x-claude-code-session-id': 'claude-1' })).toBe('claude-1');
      expect(session({ 'x-phantom-session': ' ', 'x-claude-code-session-id': 'claude-1' })).toBe('claude-1');
    });

    it('uses the OpenCode session ID with the shared affinity as a legacy fallback', () => {
      expect(session({ 'x-opencode-session': 'ses_1', 'x-opencode-session-id': 'ses_2' })).toBe('ses_2');
      expect(session({ 'x-phantom-session': 'refund-bug', 'x-opencode-session': 'ses_1' })).toBe('refund-bug');
      expect(session({ 'x-opencode-session': ' ' })).toBeNull();
    });

    it('has no session when no header has a value', () => {
      expect(session({})).toBeNull();
      expect(session({ 'x-claude-code-session-id': '  ' })).toBeNull();
    });
  });
});
