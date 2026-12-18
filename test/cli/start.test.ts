import { describe, it, expect } from 'vitest';
import { closestCommand, editDistance, startScreen } from '../../src/cli/start.mts';
import { COMMANDS } from '../../src/cli/commands.mts';
import { wordmark } from '../../src/core/brand.mts';
import { handleError } from '../../src/core/helpers.mts';
import { CliError, PhantomApiError } from '../../src/core/errors.mts';
import { unstyled } from '../../src/core/style.mts';

describe('cli/start', () => {
  it('counts single-letter edits, and suggests only a command two edits or fewer away', () => {
    expect(editDistance('serve', 'serve')).toBe(0);
    expect(editDistance('srve', 'serve')).toBe(1);
    expect(editDistance('', 'abc')).toBe(3);
    expect(closestCommand('settngs', ['settings', 'codex'])).toBe('settings');
    expect(closestCommand('frobnicate', ['settings', 'serve'])).toBeNull();
  });

  it.each([[56, 4], [76, 5], [130, 8], [196, 11]])('fills %i columns across %i lines', (width, rows) => {
    const banner = wordmark(width, rows);
    expect(banner).toHaveLength(rows);
    for (const line of banner) expect(line.trim()).toHaveLength(width);
  });

  it('draws the wordmark only in color', () => {
    expect(startScreen({}, false)).not.toContain('██████');
    expect(unstyled(startScreen({}, true))).toContain(wordmark(78, 5)[0]);
  });

  it('lists only the agents on PATH, and says when none is', () => {
    expect(startScreen({}, false, (bin) => bin === 'pi')).toContain('Start an agent: phantom pi\n');
    expect(startScreen({}, false, (bin) => bin === 'pi' || bin === 'codex')).toContain('Start an agent: phantom pi, phantom codex\n');
    expect(startScreen({}, false, () => false)).toContain('Start an agent: none found. Install pi, OpenCode, Claude Code or Codex, then run phantom again.');
  });

  it('names pi, opencode, claude, codex, settings and report, each a command the CLI has', () => {
    const named = new Set([...startScreen({}, false, () => true).matchAll(/\bphantom ([a-z]+)/g)].map((m) => m[1]));
    expect([...named].sort()).toEqual(['claude', 'codex', 'opencode', 'pi', 'report', 'settings']);
    const names = COMMANDS.map((c) => c.name);
    for (const word of named) expect(names).toContain(word);
  });

  it('prints an error as a sentence for a person and as JSON for a script, with the same exit codes', () => {
    let out = '';
    const write = (s: string) => void (out += s);
    const denied = new PhantomApiError(401, 'invalid_key', 'Key refused. Run phantom settings to fix it.');
    expect(handleError(denied, write, { human: true, env: { NO_COLOR: '1' } })).toBe(2);
    expect(out).toContain('✗ Key refused. Run phantom settings to fix it.');
    expect(out).toContain('HTTP 401, invalid_key');

    out = '';
    expect(handleError(denied, write, { human: true, env: { FORCE_COLOR: '1' } })).toBe(2);
    expect(out).toContain('\x1b[38;5;45mphantom settings\x1b[39m');

    out = '';
    expect(handleError(new CliError('Nope', 'some_code', 3), write)).toBe(3);
    expect(JSON.parse(out)).toEqual({ error: { code: 'some_code', message: 'Nope' } });

    out = '';
    expect(handleError('plain text', write, { human: true })).toBe(1);
    expect(unstyled(out)).toContain('✗ plain text');
    expect(unstyled(out)).not.toContain('unknown');

    out = '';
    handleError(new CliError('Saved key already exists.', 'key_exists'), write, { human: true });
    expect(unstyled(out)).not.toContain('key_exists');
  });
});
