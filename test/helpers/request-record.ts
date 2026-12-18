import type { RequestRecord } from '../../src/local/request-log.mts';

const NO_SIGNALS: RequestRecord['signals'] = { messages: 0, user_turns: 0, tool_calls: 0, tool_errors_last_turn: 0, images: 0, tool_schemas: 0, tool_schema_bytes: 0, tokens_est: 0 };

/** A whole request-log line: an ok Standard request on zai, with `fields` on top. */
export function requestRecord(fields: Partial<RequestRecord> = {}): RequestRecord {
  return {
    v: 2,
    at: '2026-11-28T10:00:00.000Z',
    id: 'r_00000001',
    run: 'run_00000001',
    phantom: '1.12.1',
    sensitivity: 'balanced',
    conversation: 'c_aaaa0001',
    messages: 3,
    stream: false,
    picked: 'standard',
    reason: 'router:auto',
    account: 'zai',
    model: 'glm-5.4',
    status: 200,
    outcome: 'ok',
    ms: { decide: 3, first_byte: 100, total: 900 },
    tokens: { in: 1, out: 1 },
    signals: NO_SIGNALS,
    ...fields,
  };
}
