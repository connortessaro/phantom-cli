import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { fitLine, fitText, unstyled, paint } from '../../src/core/style.mts';
import { CliError, PhantomApiError } from '../../src/core/errors.mts';
import { handleError } from '../../src/core/helpers.mts';
import { cli, cleanDirs, tenv } from '../helpers/env.ts';

describe('lines that fit the terminal', () => {
  beforeEach(() => cleanDirs());
  afterEach(() => cleanDirs());

  it('fitLine breaks a long line at a word, under its own column, a mark, or its indent', () => {
    expect(fitLine('short', 20)).toBe('short');
    expect(fitLine('  login     sign in by device code for an account', 31)).toBe('  login     sign in by device\n            code for an account');
    expect(fitLine("  ✗ I can't find the pi program on this computer", 30)).toBe("  ✗ I can't find the pi\n    program on this computer");
    expect(fitLine('    one two three four', 12)).toBe('    one two\n    three\n    four');
    expect(fitLine('see https://phantom.codes/a/very/long/link now', 20)).toBe('see\nhttps://phantom.codes/a/very/long/link\nnow');
    expect(fitLine('  a long first part here  x y z', 20)).toBe('  a long first part\n  here  x y z');
    expect(fitLine('  Undo: run phantom setup --restore to put them back', 30)).toBe('  Undo: run\n  phantom setup --restore to\n  put them back');
    expect(fitLine('a b c phantom', 8)).toBe('a b c\nphantom');
    const p = paint({ COLORTERM: 'truecolor' }, true);
    const styled = fitLine(`  ${p.cyan('phantom')} setup signs you in`, 18);
    expect(unstyled(styled)).toBe('  phantom setup\n  signs you in');
  });

  it('fitText leaves JSON, menus and spinners alone, and fits each line of the rest', () => {
    expect(fitText('{"a": "one two three four five"}', 10)).toBe('{"a": "one two three four five"}');
    expect(fitText('\r  ⠋ waiting for you to approve', 10)).toBe('\r  ⠋ waiting for you to approve');
    expect(fitText('\x1b[2K  drawn in place over a row', 10)).toBe('\x1b[2K  drawn in place over a row');
    expect(fitText('one two\nthree four', 0)).toBe('one two\nthree four');
    expect(fitText('one two\nthree four', 5)).toBe('one\ntwo\nthree\nfour');
  });

  it('a terminal of known width gets its lines broken at words; a pipe and JSON never do', async () => {
    const env = tenv();
    const narrow = await cli(['reprot'], env, { isTTY: true, stdoutIsTTY: true, columns: 30 });
    const lines = unstyled(narrow.err).split('\n');
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(30);
    expect(lines.some((l) => l.includes('phantom report'))).toBe(true);
    const piped = await cli(['reprot'], env, { isTTY: false, columns: 30 });
    expect(piped.err.trim().split('\n')).toHaveLength(1);
    const help = await cli(['--help'], env, { stdoutIsTTY: true, columns: 60 });
    expect(Math.max(...help.out.split('\n').map((l) => unstyled(l).length))).toBeLessThanOrEqual(60);
  });

  it('does not print the error code under a message a person reads', () => {
    let out = '';
    const write = (s: string) => void (out += s);
    handleError(new CliError('No local.json yet. Run phantom settings to choose your accounts and tiers.', 'local_config_missing'), write, { human: true, env: { NO_COLOR: '1' } });
    expect(out).toContain('No local.json yet');
    expect(out).not.toContain('local_config_missing');
    out = '';
    handleError(new PhantomApiError(401, 'invalid_key', 'Nope.'), write, { human: true, env: { NO_COLOR: '1' } });
    expect(out).toContain('HTTP 401, invalid_key');
  });
});
