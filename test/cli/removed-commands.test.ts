import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS } from '../../src/cli/commands.mts';
import { cleanDirs, cli, tenv } from '../helpers/env.ts';

const REMOVED = ['workspace', 'fund', 'balance', 'spend', 'keys', 'key', 'route', 'lineup', 'models', 'setup', 'verify', 'local', 'chatgpt', 'serve', 'login', 'logout', 'mcp'];

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const filesIn = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    return statSync(file).isDirectory() ? filesIn(file) : [file];
  });

describe('removed commands', () => {
  beforeEach(() => cleanDirs());
  afterEach(() => cleanDirs());

  it('the CLI exposes only supported commands', () => {
    expect(COMMANDS.map((c) => c.name).sort()).toEqual(['bug', 'claude', 'codex', 'connect', 'disconnect', 'docs', 'doctor', 'feedback', 'learning', 'off', 'on', 'opencode', 'pause', 'pi', 'replay', 'report', 'resume', 'settings', 'shell', 'status', 'task']);
  });

  it.each(REMOVED)('phantom %s is an unknown command', async (name) => {
    const r = await cli([name], tenv());
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('unknown_command');
    expect((await cli([name, '--help'], tenv())).out).not.toMatch(new RegExp(`^\\s*${name}\\b`, 'm'));
  });

  it('no source file or README tells a person to run a removed command', () => {
    const files = [...filesIn(path.join(CLI_DIR, 'src')), path.join(CLI_DIR, 'README.md')];
    const named = new RegExp(`\\bphantom (${REMOVED.join('|')})\\b`, 'g');
    const found = files.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(named)].map((m) => `${path.relative(CLI_DIR, file)}: ${m[0]}`));
    expect(found).toEqual([]);
  });
});
