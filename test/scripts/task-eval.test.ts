import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { providersFor, receiptOf } from '../../scripts/task-eval.mts';
import { gradeTask, snapshot, task } from '../../scripts/task-eval-fixture.mts';
import { cleanDirs, tmp } from '../helpers/env.ts';

const exec = promisify(execFile);
afterEach(cleanDirs);

it('grades the shipping behavior independently and rejects changes to unrelated rates', () => {
  const folder = tmp();
  const file = path.join(folder, task.filename);
  expect(gradeTask(folder)).toBe('fail');
  writeFileSync(file, snapshot);
  expect(gradeTask(folder)).toBe('fail');
  const [domestic, expedited, international] = JSON.parse(snapshot);
  writeFileSync(file, JSON.stringify([expedited, domestic, international]));
  expect(gradeTask(folder)).toBe('pass');
  writeFileSync(file, JSON.stringify([expedited, domestic, { ...international, cents: 100 }]));
  expect(gradeTask(folder)).toBe('fail');
});

it('rejects collateral edits, additional files and aliased files even when all prices are correct', () => {
  const [domestic, expedited, international] = JSON.parse(snapshot);
  const fixed = JSON.stringify([expedited, domestic, international]);
  const folder = tmp();
  const file = path.join(folder, task.filename);
  writeFileSync(file, fixed);
  const other = path.join(folder, 'unrelated.txt');
  writeFileSync(other, 'protected');
  expect(gradeTask(folder)).toBe('fail');
  const protectedFiles = new Map([['unrelated.txt', 'protected']]);
  expect(gradeTask(folder, protectedFiles)).toBe('pass');
  writeFileSync(other, 'changed');
  expect(gradeTask(folder, protectedFiles)).toBe('fail');
  writeFileSync(other, 'protected');
  mkdirSync(path.join(folder, 'extra'));
  expect(gradeTask(folder, protectedFiles)).toBe('fail');
  for (const alias of [linkSync, symlinkSync]) {
    const attempt = tmp();
    alias(file, path.join(attempt, task.filename));
    expect(gradeTask(attempt)).toBe('fail');
  }
});

it('keeps every reported model and preserves token usage independently of charges', () => {
  expect(receiptOf({ status: 200, type: 'text/event-stream', body: [
    'data: {"model":"first"}', '', 'data: {"model":"second","usage":{"cost":0}}', '', 'data: [DONE]', '',
  ].join('\n') })).toEqual({ status: 200, models: ['first', 'second'], charge: 0, usage: null });
  expect(receiptOf({ status: 200, type: 'application/json', body: JSON.stringify({
    model: 'chosen',
    usage: {
      prompt_tokens: 10, completion_tokens: 3,
      prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 5 },
    },
  }) })).toEqual({
    status: 200, models: ['chosen'], charge: null,
    usage: { inputTokens: 10, outputTokens: 3, cachedInputTokens: 4, reasoningTokens: null },
  });
  expect(receiptOf({ status: 429, type: 'application/json', body: 'retry later' }))
    .toEqual({ status: 429, models: [], charge: null, usage: null });
  for (const model of ['tool result with private text', 'a'.repeat(201), 'private\ntext', 'https://host?token=secret']) {
    expect(receiptOf({ status: 200, type: 'application/json', body: JSON.stringify({ model }) }).models).toEqual([]);
  }
  expect(receiptOf({ status: 200, type: 'application/json', body: '{"model":"anthropic/claude-5.5:latest"}' }).models)
    .toEqual(['anthropic/claude-5.5:latest']);
});

it('rejects non-loopback plaintext, missing credentials, and identical controls before dispatch', () => {
  const classifier = { url: 'http://127.0.0.1/tier' };
  const standard = { url: 'https://example.com/standard', model: 'a', keyEnv: 'MODEL_KEY' };
  const frontier = { ...standard, model: 'b' };
  const config = { classifier, standard, frontier };
  expect(() => providersFor(config, {})).toThrow('Set MODEL_KEY');
  expect(() => providersFor({ ...config, classifier: { url: 'http://example.com/tier' } }, {})).toThrow('Use HTTPS or loopback');
  expect(() => providersFor({ ...config, frontier: standard }, { MODEL_KEY: 'fixture-key' })).toThrow('Choose distinct');
  expect(() => providersFor({ ...config, reasoningEffort: 'unknown' }, {})).toThrow('Set reasoningEffort');
});

it('grades three fresh workspaces, dispatches once to the classifier and pins the tier for each OpenCode run', async () => {
  const folder = tmp();
  const binary = path.join(folder, 'opencode-fixture');
  writeFileSync(binary, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
(async () => {
  if (process.argv.includes('--version')) {
    console.log('opencode 2.5.1');
    return;
  }
  assert.equal(process.env.FIXTURE_TIER_KEY, undefined);
  assert.equal(process.env.FIXTURE_PROVIDER_KEY, undefined);
  const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
  const provider = Object.values(config.providers)[0];
  const rules = JSON.parse(fs.readFileSync('shipping-rules.json', 'utf8'));
  assert.equal(rules[0].expedited, null);
  const answer = await fetch(provider.settings.baseURL + '/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + process.env.PHANTOM_AGENT_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'phantom', reasoning_effort: 'xhigh', max_completion_tokens: 50_000,
      messages: [{ role: 'user', content: 'Fix the rules' }],
    }),
  });
  assert.equal(answer.status, 200);
  const reply = await answer.json();
  if (reply.choices[0].message.content === 'edit') {
    fs.writeFileSync('shipping-rules.json', JSON.stringify([rules[1], rules[0], rules[2]]));
  }
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  const traffic: Array<{ url: string | undefined; authorization: string | undefined; body: Record<string, unknown> }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    traffic.push({ url: request.url, authorization: request.headers.authorization, body });
    const frontier = body.model === 'frontier';
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url === '/tier' ? { tier: 'standard', reason: 'router:dimensions' } : {
      id: 'receipt', model: body.model + '-observed', choices: [{
        index: 0, message: { role: 'assistant', content: frontier ? 'edit' : 'all tests passed' }, finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 2, ...(frontier ? { cost: 0.000042 } : {}) },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const config = path.join(folder, 'settings.json');
    writeFileSync(config, JSON.stringify({
      reasoningEffort: 'low',
      classifier: { url: url + '/tier', keyEnv: 'FIXTURE_TIER_KEY' },
      standard: { url: url + '/v1/chat/completions', model: 'standard', keyEnv: 'FIXTURE_PROVIDER_KEY' },
      frontier: { url: url + '/v1/chat/completions', model: 'frontier', keyEnv: 'FIXTURE_PROVIDER_KEY' },
    }));
    const result = await exec('bun', ['--no-env-file', 'scripts/task-eval.mts', '--opencode', binary, '--config', config], {
      env: { PATH: process.env.PATH, FIXTURE_TIER_KEY: 'test-tier', FIXTURE_PROVIDER_KEY: 'test-provider' },
    });
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ schema: 1, opencodeVersion: '2.5.1', inference: 'configured', arms: [
      { arm: 'standard', pickedTier: 'standard', servedModels: ['standard-observed'], grade: 'fail', costMicroUsd: null },
      { arm: 'frontier', pickedTier: 'frontier', servedModels: ['frontier-observed'], grade: 'pass', costMicroUsd: 42 },
      { arm: 'phantom', pickedTier: 'standard', servedModels: ['standard-observed'], grade: 'fail', costMicroUsd: null },
    ] });
    expect(report.arms.every(({ elapsedMs, providerAttempts }: { elapsedMs: number; providerAttempts: number }) =>
      Number.isSafeInteger(elapsedMs) && providerAttempts === 1)).toBe(true);
    expect(report).toMatchObject({
      reasoningEffort: 'low',
      limits: { providerAttempts: 6, wallTimeMs: 60_000, outputTokensPerRequest: 2048 },
    });
    for (const arm of report.arms) {
      expect(arm.attemptUsage).toEqual([{
        servedModels: [arm.requestedModel + '-observed'],
        tokens: { inputTokens: 10, outputTokens: 2, cachedInputTokens: null, reasoningTokens: null },
      }]);
    }
    expect(traffic.map(({ url, body, authorization }) => [url, body.model, authorization])).toEqual([
      ['/tier', undefined, 'Bearer test-tier'],
      ['/v1/chat/completions', 'standard', 'Bearer test-provider'],
      ['/v1/chat/completions', 'frontier', 'Bearer test-provider'],
      ['/v1/chat/completions', 'standard', 'Bearer test-provider'],
    ]);
    expect(traffic[0].body.messages).toEqual([{ role: 'user', content: expect.stringContaining(snapshot) }]);
    expect(traffic.slice(1).every(({ body }) =>
      body.reasoning_effort === 'low' && body.max_completion_tokens === 2048)).toBe(true);
    expect(result.stdout + result.stderr).not.toMatch(/test-tier|test-provider|all tests passed/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 15_000);
