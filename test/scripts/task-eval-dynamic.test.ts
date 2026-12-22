import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { cleanDirs, tmp } from '../helpers/env.ts';

const exec = promisify(execFile);
afterEach(cleanDirs);

const agent = `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
(async () => {
  assert(!Object.keys(process.env).some(name => name.startsWith('FIXTURE_')));
  if (process.argv.includes('--version')) return console.log('opencode 2.5.1');
  const provider = Object.values(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).providers)[0];
  const rules = JSON.parse(fs.readFileSync('shipping-rules.json', 'utf8'));
  const messages = [{ role: 'user', content: 'private user task' }];
  const seen = new Set();
  async function step() {
    const response = await fetch(provider.settings.baseURL + '/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + process.env.PHANTOM_AGENT_TOKEN,
        'content-type': 'application/json',
        'x-opencode-session-id': 'private-session',
        'x-phantom-opencode-request-kind': 'primary',
        ...(messages.length > 1 && { 'x-phantom-opencode-check-exit': 'private-check:7' }),
      },
      body: JSON.stringify({ model: 'phantom', messages }),
    });
    assert.equal(response.status, 200);
    seen.add((await response.json()).model);
  }
  await step();
  await step();
  const check = (id) => messages.push(
    { role: 'assistant', tool_calls: [{ id, function: { name: 'shell', arguments: JSON.stringify({ command: 'npm test' }) } }] },
    { role: 'tool', tool_call_id: id, content: 'private failure' },
  );
  check('private-check');
  await step();
  check('private-mismatch');
  await step();
  messages.push({ role: 'assistant', content: 'private follow-up' });
  await step();
  if (seen.has('actual-frontier')) fs.writeFileSync('shipping-rules.json', JSON.stringify([rules[1], rules[0], rules[2]]));
  if (seen.size > 1) process.exitCode = 7;
})().catch(() => { process.exitCode = 1; });
`;

async function run(classifier: 'ok' | 'unavailable' | 'bad-hold' | 'missing-hold') {
  const dir = tmp();
  const binary = path.join(dir, 'agent');
  writeFileSync(binary, agent, { mode: 0o700 });
  const holds: string[] = [];
  const traffic: Array<[string, string | undefined]> = [];
  let throttled = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const target = request.url!.slice(1);
    traffic.push([target, request.headers.authorization]);
    response.setHeader('content-type', 'application/json');
    if (target === 'tier') {
      const held = String(request.headers['x-phantom-held-requests']);
      holds.push(held);
      const tier = body.messages.length === 1 ? 'standard' : 'frontier';
      if (classifier === 'unavailable') response.statusCode = 503;
      if (classifier !== 'missing-hold') {
        const count = tier === 'standard' ? '0' : held === '2' ? '1' : '2';
        response.setHeader('x-phantom-held-requests', classifier === 'bad-hold' ? '9' : count);
      }
      response.end(JSON.stringify({ tier, reason: 'router:dimensions' }));
      return;
    }
    if (holds.length && target === 'frontier' && !throttled) {
      throttled = true;
      response.statusCode = 429;
      response.setHeader('retry-after', '1');
      response.end(JSON.stringify({ error: { message: 'private rate limit' }, usage: { cost: 0.000003 } }));
      return;
    }
    response.end(JSON.stringify({
      model: 'actual-' + target, choices: [{ index: 0, message: { role: 'assistant', content: 'private answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 4, ...(target === 'frontier' && { cost: 0.000050 }) },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const config = path.join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({
      classifier: { url: base + '/tier', keyEnv: 'FIXTURE_TIER' },
      standard: { url: base + '/standard', model: 'alias', keyEnv: 'FIXTURE_STANDARD' },
      frontier: { url: base + '/frontier', model: 'alias', keyEnv: 'FIXTURE_FRONTIER' },
    }));
    const args = ['--no-env-file', 'scripts/task-eval.mts', '--dynamic', '--opencode', binary, '--config', config];
    const result = await exec('bun', args, {
      env: { PATH: process.env.PATH, FIXTURE_TIER: 'secret-tier', FIXTURE_STANDARD: 'secret-standard', FIXTURE_FRONTIER: 'secret-frontier' },
    }).then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error: { code: number; stdout: string; stderr: string }) => error);
    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).not.toMatch(/secret-|private|shipping-rules.json|Bearer/);
    for (const [target, auth] of traffic) expect(auth).toBe('Bearer secret-' + target);
    return { report: JSON.parse(result.stdout), holds, traffic: traffic.map(([target]) => target) };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

it('traces each dispatch, reuses a retried decision, and grades a mixed run after the agent exits with an error', async () => {
  const { report, holds, traffic } = await run('ok');
  expect(holds).toEqual(['0', '0', '2', '1']);
  expect(traffic.slice(10)).toEqual(['tier', 'standard', 'standard', 'tier', 'frontier', 'frontier', 'tier', 'frontier', 'tier', 'frontier']);
  const attempts = report.arms[2].attempts;
  expect(attempts[2].requestId).toBe(attempts[3].requestId);
  expect(attempts[0].requestId).not.toBe(attempts[1].requestId);
  expect(report).toMatchObject({
    schema: 2, runId: expect.any(String), inference: 'configured', arms: [
      { arm: 'standard', agentExit: 'completed', grade: 'fail', costMicroUsd: null },
      { arm: 'frontier', agentExit: 'completed', grade: 'pass', costMicroUsd: 250 },
      {
        arm: 'phantom', agentExit: 'error', grade: 'pass', costMicroUsd: null, providerAttempts: 6, classifierFailed: false,
        attempts: [
          { attemptId: 'phantom-1', stepId: 'step-1', tier: 'standard', heldRequests: 0, workerId: 'Main', kind: 'primary',
            requestedModel: 'alias', servedModels: ['actual-standard'], costMicroUsd: null, priorCheckExitCode: null },
          { attemptId: 'phantom-2', stepId: 'step-1', tier: 'standard', heldRequests: 0 },
          { attemptId: 'phantom-3', stepId: 'step-2', tier: 'frontier', heldRequests: 2, reason: 'router:dimensions',
            servedModels: [], status: 429, costMicroUsd: 3, usage: null, priorCheckExitCode: 7 },
          { attemptId: 'phantom-4', stepId: 'step-2', tier: 'frontier', heldRequests: 2, decisionMs: 0,
            servedModels: ['actual-frontier'], status: 200, usage: { inputTokens: 8, outputTokens: 4 }, priorCheckExitCode: null },
          { attemptId: 'phantom-5', stepId: 'step-3', tier: 'frontier', heldRequests: 1, costMicroUsd: 50, priorCheckExitCode: null },
          { attemptId: 'phantom-6', stepId: 'step-4', tier: 'frontier', priorCheckExitCode: null },
        ],
      },
    ],
  });
}, 15_000);

it.each(['unavailable', 'bad-hold', 'missing-hold'] as const)('blocks a routed call when the classifier is %s', async (classifier) => {
  const { report, traffic } = await run(classifier);
  expect(traffic.slice(10)).toEqual(['tier']);
  expect(report.arms[2]).toMatchObject({
    arm: 'phantom', classifierFailed: true, grade: 'unknown', providerAttempts: 0, costMicroUsd: null, attempts: [],
  });
}, 15_000);
