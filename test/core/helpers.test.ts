import { describe, it, expect, vi } from 'vitest';
import path from 'node:path';
import { parseFlags, out, handleError } from '../../src/core/helpers.mts';
import { PhantomApiError, CliError } from '../../src/core/errors.mts';
import { stateDir } from '../../src/core/state.mts';

describe('core/helpers', () => {
  describe('parseFlags', () => {
    it('parses --flag value', () => {
      expect(parseFlags(['--key', 'sk-abc'])).toEqual({ key: 'sk-abc' });
    });

    it('parses --flag=value', () => {
      expect(parseFlags(['--key=sk-abc'])).toEqual({ key: 'sk-abc' });
    });

    it('parses boolean flag', () => {
      expect(parseFlags(['--table'])).toEqual({ table: true });
    });

    it('parses multiple flags', () => {
      expect(parseFlags(['--amount', '5', '--ttl', '24', '--table'])).toEqual({
        amount: '5',
        ttl: '24',
        table: true,
      });
    });

    it('ignores positional arguments', () => {
      expect(parseFlags(['command', 'subcommand', '--flag', 'val', 'positional'])).toEqual({
        flag: 'val',
      });
    });
  });

  describe('out', () => {
    it('outputs formatted JSON when table mode is false', () => {
      let output = '';
      out({ key: 'val' }, false, () => 'table output', (s) => void (output += s));
      expect(JSON.parse(output)).toEqual({ key: 'val' });
    });

    it('outputs table format when table mode is true', () => {
      let output = '';
      out({ key: 'val' }, true, (d) => `TABLE: ${JSON.stringify(d)}`, (s) => void (output += s));
      expect(output).toContain('TABLE: {"key":"val"}');
    });

    it('uses process.stdout when stdout argument is omitted', () => {
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        out({ key: 'default_out' }, false, () => '');
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('handleError', () => {
    it('handles PhantomApiError with 401/403 status returning 2', () => {
      let output = '';
      const code = handleError(new PhantomApiError(401, 'unauthorized', 'bad key'), (s) => void (output += s));
      expect(code).toBe(2);
      expect(JSON.parse(output)).toEqual({ error: { status: 401, code: 'unauthorized', message: 'bad key' } });
    });

    it('handles PhantomApiError with other status returning 1', () => {
      let output = '';
      const code = handleError(new PhantomApiError(500, 'server_error', 'boom'), (s) => void (output += s));
      expect(code).toBe(1);
    });

    it('handles CliError returning custom code or 1', () => {
      let output = '';
      const code = handleError(new CliError('invalid', 'custom', 3), (s) => void (output += s));
      expect(code).toBe(3);
      expect(JSON.parse(output)).toEqual({ error: { code: 'custom', message: 'invalid' } });
    });

    it('handles generic unknown error returning 1', () => {
      let output = '';
      const code = handleError(new Error('general fault'), (s) => void (output += s));
      expect(code).toBe(1);
      expect(JSON.parse(output)).toEqual({ error: { code: 'unknown', message: 'general fault' } });
    });

    it('handles non-Error primitive error returning 1', () => {
      let output = '';
      const code = handleError('string failure', (s) => void (output += s));
      expect(code).toBe(1);
      expect(JSON.parse(output)).toEqual({ error: { code: 'unknown', message: 'string failure' } });
    });

    it('uses process.stderr when stderr argument is omitted', () => {
      const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const code = handleError(new Error('stdout error'));
        expect(code).toBe(1);
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('stateDir', () => {
    it('returns default ~/.config/phantom when PHANTOM_STATE_DIR is not set', () => {
      const dir = stateDir({});
      expect(dir.endsWith(`.config${path.sep}phantom`)).toBe(true);
    });
  });
});
