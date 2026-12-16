import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { HELP, ENV_VARS, helpText } from '../../src/cli/help.mts';
import { paint, unstyled } from '../../src/core/style.mts';
import { COMMANDS } from '../../src/cli/commands.mts';
import { VERSION } from '../../src/core/version.mts';

describe('cli/help', () => {
  it('HELP lists every environment variable and every command', () => {
    for (const v of ENV_VARS) expect(HELP).toContain(v.name);
    for (const c of COMMANDS) expect(HELP).toContain(`phantom ${c.name}`);
  });

  it("keeps settings' script flags out of the short help: only phantom settings --help has them", () => {
    const settings = COMMANDS.find((c) => c.name === 'settings')!;
    for (const flag of ['--standard', '--stdin', '--service']) {
      expect(settings.help).toContain(flag);
      expect(HELP).not.toContain(flag);
    }
  });

  it('groups the commands under START, SET UP, CHECK and MORE, in that order, and paints only the commands at a terminal', () => {
    const at = ['START', 'SET UP', 'CHECK', 'MORE', 'ENVIRONMENT'].map((heading) => HELP.indexOf(`  ${heading}`));
    expect(at).not.toContain(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(HELP).toContain('phantom settings key set <account>');
    expect(HELP).toContain('routes your coding agents to your own accounts');
    const colored = helpText(paint({}, true));
    expect(colored).toContain('\x1b[38;5;45mphantom doctor\x1b[39m');
    expect(unstyled(colored)).toBe(HELP);
  });

  it('VERSION matches package.json', () => {
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../../package.json'), 'utf-8'));
    expect(VERSION).toBe(pkg.version);
  });
});
