import { describe, it, expect } from 'vitest';
import { problemNotice, statusLine, type Answered } from '../../src/local/status-line.mts';

const standard: Answered = { pick: { tier: 'standard', reason: 'router:fall_open' }, account: 'zai', model: 'glm-5.4', status: 200 };
const frontier: Answered = { ...standard, pick: { tier: 'frontier', reason: 'router:dimensions' }, account: 'chatgpt', model: 'gpt-6.1-sol' };

describe('local/status-line: the footer line pi shows for each request', () => {
  it('names the tier, the model and account that answered, and why in plain words', () => {
    expect(statusLine(standard)).toBe('phantom: Standard, glm-5.4 on zai, a routine step');
    expect(statusLine(frontier)).toBe('phantom: Frontier, gpt-6.1-sol on chatgpt, a hard step');
  });

  it.each([
    [{ tier: 'standard', reason: 'helper' }, 'a helper agent'],
    [{ tier: 'frontier', reason: 'said-failed' }, 'you said it failed'],
    [{ tier: 'frontier', reason: 'agent-failed' }, 'the agent said it failed'],
    [{ tier: 'standard', reason: 'too-large' }, 'chat too long to move up'],
    [{ tier: 'frontier', reason: 'router:unavailable' }, 'no tier from PHANTOM'],
    [{ tier: 'frontier', reason: 'router:capable_hold' }, 'staying on Frontier after a move up'],
    [{ tier: 'standard', reason: 'router:dimensions' }, 'a routine step'],
    [{ tier: 'frontier', reason: 'router:override' }, 'a hard reason'],
    [{ tier: 'frontier', reason: 'image' }, "an image Standard's model can't read"],
    [{ tier: 'standard', reason: 'image' }, "an image Frontier's model can't read"],
    [{ tier: 'frontier', reason: 'router:something_new' }, 'router:something_new'],
  ] as const)('%o reads "%s"', (pick, words) => {
    expect(statusLine({ ...standard, pick: pick as Answered['pick'] }).endsWith(`, ${words}`)).toBe(true);
  });

  it('keeps a header-safe line: no key pasted as a name, nothing outside printable ASCII', () => {
    const line = statusLine({ ...standard, account: 'sk-planted-0123456789abcdef0123456789', model: 'glm-5.4·大\r\nx' });
    expect(line).not.toContain('sk-planted-0123456789abcdef0123456789');
    expect(line).toMatch(/^[\x20-\x7e]+$/);
  });
});

describe('local/status-line: the message pi shows loudly when something went wrong', () => {
  it('none for a plain answer', () => {
    expect(problemNotice(standard)).toBeNull();
    expect(problemNotice(frontier)).toBeNull();
  });

  it('an error answer names the account and status', () => {
    expect(problemNotice({ ...standard, status: 429 })).toBe('phantom: Standard (glm-5.4 on zai) answered 429.');
    expect(problemNotice({ ...frontier, status: 502, outcome: 'unreachable' })).toBe("phantom: Frontier (gpt-6.1-sol on chatgpt) couldn't be reached.");
    expect(problemNotice({ ...frontier, status: 502, outcome: 'unreachable', code: 'ECONNRESET' })).toBe("phantom: Frontier (gpt-6.1-sol on chatgpt) couldn't be reached (ECONNRESET).");
    expect(problemNotice({ ...frontier, status: 503, outcome: 'not-signed-in' })).toBe('phantom: Frontier (gpt-6.1-sol on chatgpt) has no usable ChatGPT sign-in. Run phantom settings chatgpt login.');
  });

  it('problems saving the request log or traces join the notice, alone or after the answer\'s own', () => {
    const saved = 'phantom could not save a trace in /t (ENOSPC). Requests still go through.';
    expect(problemNotice({ ...standard, saveProblems: [saved] })).toBe(`phantom: ${saved}`);
    expect(problemNotice({ ...standard, status: 500, saveProblems: [saved] })).toBe(`phantom: Standard (glm-5.4 on zai) answered 500. ${saved}`);
    expect(problemNotice({ ...standard, saveProblems: [] })).toBeNull();
  });

  it("an image the answering model can't read: says it was told so", () => {
    expect(problemNotice({ ...standard, imagesLeftOut: true })).toBe(
      "phantom: glm-5.4 on zai can't read images, so it was told it can't see your image and answered from your text.",
    );
  });

  it('no tier from PHANTOM: names the tier the request went to and the real cause, a refused key as a key and a network as a network', () => {
    const keyRefused = 'PHANTOM refused the PHANTOM key (HTTP 401). Run phantom doctor to check it, then phantom login.';
    expect(problemNotice({ ...standard, pick: { tier: 'standard', reason: 'router:unavailable', noTier: { cause: 'key-refused', sentence: keyRefused } } })).toBe(
      `phantom: phantom got no tier from PHANTOM, so this request went to Standard. ${keyRefused}`,
    );
    const offline = 'phantom could not reach phantom.codes. Check that you are online, then try again.';
    expect(problemNotice({ ...frontier, pick: { tier: 'frontier', reason: 'router:unavailable', noTier: { cause: 'unreachable', sentence: offline } } })).toBe(
      `phantom: phantom got no tier from PHANTOM, so this request went to Frontier. ${offline}`,
    );
  });

  it("PHANTOM's own router failed: says so, not that this computer is offline", () => {
    expect(problemNotice({ ...frontier, pick: { tier: 'frontier', reason: 'router:unavailable' } })).toBe("phantom: PHANTOM's router failed on this request, so it went to Frontier.");
  });

  it("the chosen tier's account refused its key and the other tier's account answered: says which, and the fix", () => {
    const keyRefusedBy = { account: 'zai', tier: 'standard' as const, status: 401 };
    expect(problemNotice({ ...frontier, keyRefusedBy })).toBe(
      'phantom: Standard\'s account "zai" refused its key (HTTP 401), so Frontier\'s account "chatgpt" answered. Run phantom doctor to see which key is wrong, then phantom settings to set it.',
    );
  });

  it("an error answer with advice from the relay says the advice in place of the status", () => {
    const advice = 'ChatGPT did not accept the sign-in (401 token_expired). Run phantom settings chatgpt login.';
    expect(problemNotice({ ...frontier, status: 401, advice })).toBe(`phantom: Frontier (gpt-6.1-sol on chatgpt): ${advice}`);
  });
});

it('announces only the first answer and switches without exposing unknown reasons', async () => {
  const {switchNotices} = await import('../../src/local/status-line.mts');
  const lines:string[]=[];
  const notice=switchNotices(line=>lines.push(line));
  const start={picked:'standard',model:'small',outcome:'ok',reason:'router:dimensions'} as const;
  notice(start);notice(start);
  notice({...start,picked:'frontier',outcome:'upstream-error'});
  notice({...start,picked:'frontier',reason:'helper'});
  notice({...start,picked:'frontier',model:'large',reason:'private'});
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain('Frontier');
  expect(lines[1]).not.toContain('private');
});
