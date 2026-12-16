// docs: `phantom mcp` run as a real process (src/phantom.mts mcp), spoken to over its stdin and stdout the way an agent does: both the older initialize handshake and the newer server/discover opening get the tool list, stdout carries only protocol messages, and the process exits when the agent closes stdin. With no saved management session it exits 1 without a byte on stdout
import { spawn } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BASE } from '../helpers/fetch.ts';
import { cleanDirs, tmp } from '../helpers/env.ts';

afterEach(cleanDirs);

const entryPoint = path.resolve(__dirname, '../../src/phantom.mts');
const SITE = new URL(BASE).origin;

function startMcpProcess(stateDir: string) {
  const child = spawn('node', ['--experimental-strip-types', entryPoint, 'mcp'], {
    env: { ...process.env, PHANTOM_STATE_DIR: stateDir, PHANTOM_BASE_URL: BASE, PHANTOM_KEYCHAIN: '0', NO_COLOR: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let standardOutput = '';
  let standardError = '';
  const replies = new Map<number, (message: { result?: Record<string, unknown>; error?: unknown }) => void>();
  child.stdout.on('data', (chunk) => {
    standardOutput += chunk;
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const message = JSON.parse(line) as { id?: number };
      if (typeof message.id === 'number') replies.get(message.id)?.(message);
    }
  });
  child.stderr.on('data', (chunk) => (standardError += chunk));
  let nextId = 1;
  return {
    ask: (method: string, params: Record<string, unknown>) =>
      new Promise<{ result?: Record<string, unknown>; error?: unknown }>((resolve) => {
        const id = nextId++;
        replies.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      }),
    notify: (method: string) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'),
    closeStdin: () => child.stdin.end(),
    exited: new Promise<number | null>((resolve) => child.on('exit', resolve)),
    standardOutput: () => standardOutput,
    standardError: () => standardError,
    kill: () => child.kill(),
  };
}

function stateDirWithSession(): string {
  const stateDir = tmp('phantom-mcp-state-');
  chmodSync(stateDir, 0o700);
  const file = path.join(stateDir, 'management');
  writeFileSync(file, JSON.stringify({ site: SITE, workspaceId: 'ws_1', managementToken: 'token-secret' }), { mode: 0o600 });
  return stateDir;
}

const TOOL_COUNT = 12;

describe('phantom mcp as a process', () => {
  it('answers the older initialize handshake with its tools, then exits when stdin closes', async () => {
    const agent = startMcpProcess(stateDirWithSession());
    try {
      const initialized = await agent.ask('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      expect(initialized.result).toMatchObject({ serverInfo: { name: 'phantom-mcp-server' }, capabilities: { tools: expect.anything() } });
      agent.notify('notifications/initialized');
      const listed = await agent.ask('tools/list', {});
      expect((listed.result as { tools: unknown[] }).tools).toHaveLength(TOOL_COUNT);
      agent.closeStdin();
      expect(await agent.exited).toBe(0);
      expect(agent.standardError()).toBe('');
      for (const line of agent.standardOutput().split('\n').filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow();
    } finally {
      agent.kill();
    }
  }, 30_000);

  it('answers the newer server/discover opening with the versions it supports', async () => {
    const agent = startMcpProcess(stateDirWithSession());
    try {
      const discovered = await agent.ask('server/discover', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} },
      });
      expect(discovered.result).toMatchObject({ supportedVersions: expect.arrayContaining(['2026-07-28']) });
    } finally {
      agent.kill();
    }
  }, 30_000);

  it('exits 1 with the sign-in-again sentence on stderr and nothing on stdout when no session is saved', async () => {
    const agent = startMcpProcess(tmp('phantom-mcp-empty-'));
    expect(await agent.exited).toBe(1);
    expect(agent.standardOutput()).toBe('');
    expect(agent.standardError()).toContain('phantom logout, then phantom login');
  }, 30_000);
});
