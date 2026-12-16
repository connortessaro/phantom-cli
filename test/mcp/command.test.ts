// docs: `phantom mcp` as the CLI runs it: with no saved management session it stops before serving and tells the person to sign in again
import { afterEach, describe, expect, it } from 'vitest';
import { cleanDirs, cli, tenv } from '../helpers/env.ts';

afterEach(cleanDirs);

describe('phantom mcp', () => {
  it('stops with a sentence on stderr and nothing on stdout when no management session is saved', async () => {
    const result = await cli(['mcp'], tenv());
    expect(result.code).toBe(1);
    expect(result.out).toBe('');
    expect(result.error()).toMatchObject({ code: 'no_management_session', message: expect.stringContaining('phantom logout, then phantom login') });
  });

  it('lists mcp in the help', async () => {
    const result = await cli(['--help'], tenv());
    expect(result.out).toContain('phantom mcp');
  });
});
