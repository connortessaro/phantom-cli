import { describe, it, expect } from 'vitest';
import { limitReply, errorMessageOf } from '../../src/local/limits.mts';

const ZAI = { tier: 'standard' as const, account: 'zai', provider: 'zai-coding-plan' };
const CHATGPT = { tier: 'frontier' as const, account: 'chatgpt', provider: 'openai-chatgpt' };
const DEEPSEEK = { tier: 'standard' as const, account: 'deepseek', provider: 'deepseek' };

const zaiError = (code: string, message: string) => JSON.stringify({ error: { code, message } });

describe('limitReply', () => {
  it("Z.ai's 5-hour limit: names the tier and account, and passes on the reset time from Z.ai's message", () => {
    const reply = limitReply(ZAI, { text: zaiError('1308', 'Usage limit reached for 5 hour. Your limit will reset at 2026-12-07 15:00:00'), retryAfter: null });
    expect(reply.code).toBe('1308');
    expect(reply.message).toContain('Standard');
    expect(reply.message).toContain('zai');
    expect(reply.message).toContain('2026-12-07 15:00:00');
    expect(reply.advice).toContain('2026-12-07 15:00:00');
    expect(JSON.parse(reply.body)).toEqual({ error: { type: 'rate_limit_error', code: '1308', message: reply.message } });
  });

  it("Z.ai's weekly limit and its extra-usage limits read their reset time the same way", () => {
    expect(limitReply(ZAI, { text: zaiError('1310', 'Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-12-10 09:30:00'), retryAfter: null }).message).toContain('2026-12-10 09:30:00');
    expect(limitReply(ZAI, { text: zaiError('1316', 'Usage limit reached for the past 5 hours. Insufficient balance for extra usage. Resets at 2026-12-07 18:00:00.'), retryAfter: null }).message).toContain('2026-12-07 18:00:00');
  });

  it("Z.ai sends its code as a number too", () => {
    const text = JSON.stringify({ error: { code: 1308, message: 'Usage limit reached for 5 hour. Your limit will reset at 2026-12-07 15:00:00' } });
    expect(limitReply(ZAI, { text, retryAfter: null }).code).toBe('1308');
  });

  it("the ChatGPT plan's usage limit: links its usage page, keeps the code, and leaves out the plan's own message", () => {
    const text = JSON.stringify({ error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'PLAN-DIAGNOSTIC-TEXT' } });
    const reply = limitReply(CHATGPT, { text, retryAfter: null });
    expect(reply.code).toBe('subscription_sharing_usage_limit_exceeded');
    expect(reply.message).toContain('Frontier');
    expect(reply.message).toContain('https://chatgpt.com/settings/usage');
    expect(reply.message).not.toContain('PLAN-DIAGNOSTIC-TEXT');
  });

  it('a Retry-After longer than phantom waits: says how long, in minutes or hours', () => {
    expect(limitReply(DEEPSEEK, { text: '', retryAfter: '7200' }).message).toContain('2 hours');
    expect(limitReply(DEEPSEEK, { text: '', retryAfter: '600' }).message).toContain('10 minutes');
    const at = Date.parse('2026-12-07T12:00:00Z');
    expect(limitReply(DEEPSEEK, { text: '', retryAfter: 'Mon, 07 Dec 2026 13:00:00 GMT' }, at).message).toContain('1 hour');
  });

  it("another provider's 429: quotes what it said, cut to a few lines", () => {
    const said = limitReply(DEEPSEEK, { text: JSON.stringify({ error: { message: 'You exceeded your current quota.' } }), retryAfter: null });
    expect(said.code).toBeNull();
    expect(said.message).toContain('You exceeded your current quota.');
    const plain = limitReply(DEEPSEEK, { text: 'slow down', retryAfter: null });
    expect(plain.message).toContain('slow down');
    const long = limitReply(DEEPSEEK, { text: JSON.stringify({ error: { message: 'x'.repeat(5000) } }), retryAfter: null });
    expect(long.message.length).toBeLessThan(600);
  });

  it('a 429 with no body and no Retry-After still names the tier and account', () => {
    const reply = limitReply(DEEPSEEK, { text: '', retryAfter: null });
    expect(reply.message).toContain('Standard');
    expect(reply.message).toContain('deepseek');
  });

  it('a key pasted into the account name or the reset text is masked', () => {
    const key = 'sk-ant-api03-PLANTEDKEY1234567890abcdef';
    const reply = limitReply({ ...ZAI, account: key }, { text: zaiError('1308', `Your limit will reset at ${key}`), retryAfter: null });
    expect(reply.message).not.toContain(key);
    expect(reply.advice).not.toContain(key);
  });
});

describe('errorMessageOf', () => {
  it("reads error.message from an error body, and nothing from anything else", () => {
    expect(errorMessageOf(JSON.stringify({ error: { message: 'Free models allow 200 requests a day per workspace.' } }))).toBe('Free models allow 200 requests a day per workspace.');
    expect(errorMessageOf('not json')).toBeNull();
    expect(errorMessageOf(JSON.stringify({ error: 'flat' }))).toBeNull();
  });
});
