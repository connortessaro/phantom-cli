import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { HELP } from '../../src/cli/help.mts';

describe('cli/process', () => {
  const cliDir = path.resolve(__dirname, '../..');
  const scriptPath = path.join(cliDir, 'src', 'phantom.mts');

  it('executes the CLI entry point directly with --help without syntax errors', () => {
    const stdout = execFileSync('node', ['--experimental-strip-types', scriptPath, '--help'], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1' },
    });
    expect(stdout).toBe(HELP + '\n');
  });

  it('declares a private package with no npm publishing fields', () => {
    const manifest = JSON.parse(readFileSync(path.join(cliDir, 'package.json'), 'utf8'));
    expect(manifest.name).toBe('@phantomcodes/cli');
    expect(manifest.private).toBe(true);
    expect(manifest.bin).toBeUndefined();
    expect(manifest.publishConfig).toBeUndefined();
    expect(manifest.files).toBeUndefined();
    expect(manifest.scripts.prepare).toBeUndefined();
    expect(manifest.license).toBe('MIT');
    expect(readFileSync(path.join(cliDir, 'LICENSE'), 'utf8')).toMatch(/^MIT License/);
    const readme = readFileSync(path.join(cliDir, 'README.md'), 'utf8');
    expect(readme).not.toMatch(/`phantom-key`|\bpai (login|setup|key|claude|codex|pi|fund)\b|@phantomcodes\/pai/);
  });
});
