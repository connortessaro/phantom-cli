import { describe, it, expect } from 'vitest';
import { PhantomApiError, CliError, die } from '../../src/core/errors.mts';
import { handleError } from '../../src/core/helpers.mts';

describe('core/errors', () => {
  it('instantiates PhantomApiError with status, code and message', () => {
    const err = new PhantomApiError(401, 'invalid_key', 'unauthorized');
    expect(err.name).toBe('PhantomApiError');
    expect(err.status).toBe(401);
    expect(err.code).toBe('invalid_key');
    expect(err.message).toBe('unauthorized');
  });

  it('instantiates CliError with message and code', () => {
    const err = new CliError('missing arg', 'invalid_flag');
    expect(err.name).toBe('CliError');
    expect(err.message).toBe('missing arg');
    expect(err.code).toBe('invalid_flag');
  });

  it('die() throws CliError', () => {
    expect(() => die('fatal error', 'fatal_code')).toThrow(CliError);
    try {
      die('fatal error', 'fatal_code');
    } catch (e: unknown) {
      expect((e as CliError).code).toBe('fatal_code');
      expect((e as CliError).message).toBe('fatal error');
    }
  });

  describe('handleError and exit codes', () => {
    it('handles PhantomApiError with 401 as exit 2', () => {
      let stderr = '';
      const err = new PhantomApiError(401, 'invalid_key', 'Unauthorized');
      const code = handleError(err, (s) => void (stderr += s));
      expect(code).toBe(2);
      expect(JSON.parse(stderr)).toEqual({
        error: { status: 401, code: 'invalid_key', message: 'Unauthorized' },
      });
    });

    it('handles CliError as exit 1', () => {
      let stderr = '';
      const err = new CliError('Invalid flag', 'bad_flag');
      const code = handleError(err, (s) => void (stderr += s));
      expect(code).toBe(1);
      expect(JSON.parse(stderr)).toEqual({
        error: { code: 'bad_flag', message: 'Invalid flag' },
      });
    });

    it('handles unknown Error as exit 1 with unknown error code', () => {
      let stderr = '';
      const err = new Error('Something broke');
      const code = handleError(err, (s) => void (stderr += s));
      expect(code).toBe(1);
      expect(JSON.parse(stderr)).toEqual({
        error: { code: 'unknown', message: 'Something broke' },
      });
    });
  });
});
