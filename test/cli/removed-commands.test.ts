import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS } from '../../src/cli/commands.mts';
import { cleanDirs, cli, tenv } from '../helpers/env.ts';

const REMOVED = ['workspace', 'fund', 'balance', 'spend', 'keys', 'key', 'route', 'lineup', 'models', 'setup', 'verify', 'local', 'chatgpt', 'serve'];

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const filesIn = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    return statSync(file).isDirectory() ? filesIn(file) : [file];
  });

describe('removed commands', () => {
  beforeEach(() => cleanDirs());
  afterEach(() => cleanDirs());

  it('the CLI has the agents, login, logout, mcp, config, report, replay, doctor, status, docs, feedback and bug, and nothing else', () => {
    expect(COMMANDS.map((c) => c.name).sort()).toEqual(['bug', 'claude', 'codex', 'docs', 'doctor', 'feedback', 'login', 'logout', 'mcp', 'opencode', 'pi', 'replay', 'report', 'settings', 'status']);
  });

  it.each(REMOVED)('phantom %s is an unknown command', async (name) => {
    const r = await cli([name], tenv({ PHANTOM_API_KEY: 'sk-phantom-test' }));
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('unknown_command');
    expect((await cli([name, '--help'], tenv())).out).not.toMatch(new RegExp(`^\\s*${name}\\b`, 'm'));
  });

  it('no source file, README or agent skill tells a person to run a removed command', () => {
    const files = [...filesIn(path.join(CLI_DIR, 'src')), ...filesIn(path.join(CLI_DIR, 'skills')), path.join(CLI_DIR, 'README.md')];
    const named = new RegExp(`\\bphantom (${REMOVED.join('|')})\\b`, 'g');
    const found = files.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(named)].map((m) => `${path.relative(CLI_DIR, file)}: ${m[0]}`));
    expect(found).toEqual([]);
  });
});
