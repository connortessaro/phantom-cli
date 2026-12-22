import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { openCodeRoutingProblem } from '../../src/agents/opencode-check.mts';
import { tmp, cleanDirs } from '../helpers/env.ts';

const RUN = { model: 'phantom-relay-ab12/phantom', providers: { 'phantom-relay-ab12': { models: { 'phantom': { name: 'phantom' } } } } };

function fakeOpenCode(waits: boolean): { env: Record<string, string>; helperPid: () => number } {
  const bin = tmp('fake-opencode-');
  const pidFile = path.join(bin, 'helper.pid');
  writeFileSync(
    path.join(bin, 'opencode'),
    `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const helper = spawn('sleep', ['75'], { stdio: ['ignore', 'inherit', 'inherit'] });
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid));
const run = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
const answer = process.argv[2] === 'models' ? 'phantom-relay-ab12/phantom\\n' : JSON.stringify([{ type: 'document', info: run }]);
process.stdout.write(answer, () => { if (!${waits}) process.exit(0); });
`,
  );
  chmodSync(path.join(bin, 'opencode'), 0o755);
  return {
    env: { PATH: `${bin}:${process.env.PATH}`, OPENCODE_CONFIG_CONTENT: JSON.stringify(RUN) },
    helperPid: () => Number(readFileSync(pidFile, 'utf8')),
  };
}

/** Whether `pid` still runs a second later (a stopped process can linger briefly until the system clears it). */
async function alive(pid: number): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

describe('agents/opencode-check: waiting for OpenCode', () => {
  afterEach(() => cleanDirs());

  it('honors the task cancellation signal during session lookup and kills the helper', async () => {
    const fake = fakeOpenCode(true);
    const controller = new AbortController();
    const pidFile = path.join(fake.env.PATH.split(':')[0], 'helper.pid');
    const check = openCodeRoutingProblem(fake.env, ['run','--session','ses_example'], process.cwd(), 4000, undefined, controller.signal);
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise(r => setTimeout(r, 20));
    expect(existsSync(pidFile)).toBe(true);
    const start = Date.now();
    controller.abort();
    await expect(check).rejects.toMatchObject({ name:'AbortError' });
    expect(Date.now() - start).toBeLessThan(2000);
    expect(await alive(fake.helperPid())).toBe(false);
    await expect(openCodeRoutingProblem(fake.env, ['run'], process.cwd(), 4000, undefined, controller.signal))
      .rejects.toMatchObject({ name:'AbortError' });
  }, 10000);

  it('OpenCode and a helper it started both hang: phantom stops at its time limit and stops the helper too', async () => {
    const fake = fakeOpenCode(true);
    const started = Date.now();
    const problem = await openCodeRoutingProblem(fake.env, ['run', 'x'], tmp('folder-'), 1500);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(problem).toContain('OpenCode gave no answer within 1.5 seconds');
    expect(await alive(fake.helperPid())).toBe(false);
  }, 10_000);

  it('OpenCode answers and exits while a helper still holds its output open: phantom uses the answer at once and stops the helper', async () => {
    const fake = fakeOpenCode(false);
    const started = Date.now();
    const problem = await openCodeRoutingProblem(fake.env, ['run', 'x'], tmp('folder-'), 5000);
    expect(problem).toBeNull();
    expect(Date.now() - started).toBeLessThan(4000);
    expect(await alive(fake.helperPid())).toBe(false);
  }, 10_000);

  it('Ctrl+C while OpenCode hangs: phantom stops OpenCode and its helper, then exits on the signal', async () => {
    const fake = fakeOpenCode(true);
    const check = fileURLToPath(new URL('../../src/agents/opencode-check.mts', import.meta.url));
    const script = `import { openCodeRoutingProblem } from ${JSON.stringify(check)}; await openCodeRoutingProblem(JSON.parse(process.env.FAKE_ENV), ['run', 'x'], process.cwd(), 60000);`;
    const phantom = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: tmp('folder-'), env: { ...process.env, FAKE_ENV: JSON.stringify(fake.env) }, stdio: 'ignore' });
    const pidFile = path.join(fake.env.PATH.split(':')[0], 'helper.pid');
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    const ended = new Promise<NodeJS.Signals | null>((resolve) => phantom.on('exit', (_code, signal) => resolve(signal)));
    phantom.kill('SIGINT');
    expect(await ended).toBe('SIGINT');
    expect(await alive(fake.helperPid())).toBe(false);
  }, 15_000);
});
