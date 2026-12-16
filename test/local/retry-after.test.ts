import { describe, it, expect, afterEach, vi } from 'vitest';
import { pause, retryAfterMs } from '../../src/local/retry-after.mts';

afterEach(() => {
  vi.useRealTimers();
});

describe('retryAfterMs', () => {
  it('reads whole seconds', () => {
    expect(retryAfterMs('3')).toBe(3000);
    expect(retryAfterMs(' 12 ')).toBe(12_000);
  });

  it('reads an HTTP date', () => {
    const now = Date.parse('2026-12-02T00:00:00.000Z');
    expect(retryAfterMs('Wed, 02 Dec 2026 00:00:30 GMT', now)).toBe(30_000);
  });

  it('says nothing for a missing, empty or unreadable value', () => {
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs(undefined)).toBeNull();
    expect(retryAfterMs('')).toBeNull();
    expect(retryAfterMs('   ')).toBeNull();
    expect(retryAfterMs('soon')).toBeNull();
    expect(retryAfterMs('1e1')).toBeNull();
  });

  it('refuses what the header does not allow: hex, fractions, exponents, a sign', () => {
    expect(retryAfterMs('0x3c')).toBeNull();
    expect(retryAfterMs('0.5')).toBeNull();
    expect(retryAfterMs('1e1')).toBeNull();
    expect(retryAfterMs('+5')).toBeNull();
  });

  it('keeps a date already past at or below zero, for the caller to refuse', () => {
    const now = Date.parse('2026-12-02T00:01:00.000Z');
    expect(retryAfterMs('Wed, 02 Dec 2026 00:00:30 GMT', now)).toBe(-30_000);
  });
});

describe('pause', () => {
  it('ends after the time', async () => {
    vi.useFakeTimers();
    let done = false;
    const paused = pause(1000, new AbortController().signal).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await paused;
    expect(done).toBe(true);
  });

  it('ends early when the signal aborts', async () => {
    const abort = new AbortController();
    const paused = pause(60_000, abort.signal);
    abort.abort();
    await paused;
  });

  it('does nothing for a signal already aborted', async () => {
    const abort = new AbortController();
    abort.abort();
    await pause(60_000, abort.signal);
  });
});
