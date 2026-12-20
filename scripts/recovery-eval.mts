import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runToken } from '../src/core/loopback.mts';
import { isObject } from '../src/local/chat-answer.mts';
import { TIERS, type Tier } from '../src/local/config.mts';
import { startLocalServer } from '../src/local/server.mts';
import { classifierHistory, editHeader } from '../src/agents/opencode-edits.mts';
import { fixtureCharge, fixtureResponse, gradeTask, snapshot, task } from './task-eval-fixture.mts';
import { openCodeVersion, runOpenCode } from './task-eval-opencode.mts';

const [domestic, expedited, international] = JSON.parse(snapshot);
const partial = JSON.stringify([international, domestic, expedited], null, 2) + '\n';
const fixed = JSON.stringify([international, expedited, domestic], null, 2) + '\n';
const maxAttempts = 6;
const continuationMs = 15_000;
const outputTokensPerRequest = 2048;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const normalized = (value: unknown, root: string) => JSON.stringify(value)
  .replaceAll(root, '<home>').replaceAll(/phantom-relay-[0-9a-f]{4}\b/g, '<relay>');

function edit(id: string, before: string, after: string) {
  return {
    index: 0, type: 'function', id,
    function: { name: 'edit', arguments: JSON.stringify({ path: task.filename, oldString: before.trim(), newString: after.trim() }) },
  };
}

const prefix = [
  edit('partial', snapshot, partial),
  edit('missing1', 'missing rate A', 'unused'),
  edit('missing2', 'missing rate B', 'unused'),
];

export function checkpoint(folder: string, requests: string[], failures: string[]) {
  const file = path.join(folder, task.filename);
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.size !== Buffer.byteLength(partial) || readdirSync(folder).length !== 1) {
    throw new Error('Unexpected checkpoint workspace.');
  }
  const contents = readFileSync(file, 'utf8');
  if (contents !== partial || gradeTask(folder) !== 'fail') {
    throw new Error('Unexpected checkpoint workspace.');
  }
  if (requests.length !== prefix.length + 1 || failures.join(',') !== 'missing1,missing2') {
    throw new Error('Incomplete edit history.');
  }
  return {
    workspaceSha256: digest(contents), historySha256: digest(JSON.stringify(requests)),
    matchedEditFailures: failures.length, incomingHeldRequests: 0, providerAttempts: prefix.length,
    remainingAttempts: maxAttempts - prefix.length, outputTokensPerRequest, remainingMs: continuationMs,
    costMicroUsd: prefix.length * fixtureCharge('fixture-standard'), grade: 'fail',
  };
}

type Prefix = ReturnType<typeof checkpoint>;
type Recommendation = { recommendedTier: Tier; heldRequests: number; decisionMs: number };
type Saved = ReturnType<typeof seal>;
type Branch = { choice: Tier; saved: Saved; repairs: boolean };

export function recoveryCase(name: string): Record<Tier, boolean> {
  switch (name) {
    case 'handoff': return { standard: false, frontier: true };
    case 'retry': return { standard: true, frontier: false };
    case 'both': return { standard: true, frontier: true };
    case 'neither': return { standard: false, frontier: false };
    default: throw new Error('Invalid recovery case.');
  }
}

const fingerprint = (state: object) => digest(JSON.stringify(state, Object.keys(state).sort()));

export function seal(state: Prefix, recommendation: Recommendation) {
  const data = { ...state, ...recommendation, id: fingerprint(state) };
  return { data, integrity: fingerprint(data) };
}

export function verifyReplay(state: Prefix, saved: Saved) {
  const { recommendedTier, heldRequests, decisionMs } = saved.data;
  const restored = seal(state, { recommendedTier, heldRequests, decisionMs });
  if (restored.integrity !== saved.integrity || fingerprint(saved.data) !== saved.integrity) {
    throw new Error('Checkpoint mismatch.');
  }
}

export function localTierURL(input: string) {
  const url = new URL(input);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.search || url.hash) {
    throw new Error('Use a local tier fixture on 127.0.0.1.');
  }
  return url;
}

async function recommendation(url: URL | undefined, messages: unknown[]): Promise<Recommendation> {
  if (!url) return { recommendedTier: 'frontier', heldRequests: 2, decisionMs: 0 };
  const started = performance.now();
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json', 'x-phantom-held-requests': '0' },
    body: JSON.stringify({ messages, sensitivity: 'balanced' }),
  });
  const answer: unknown = await response.json();
  const held = response.headers.get('x-phantom-held-requests');
  if (!response.ok || !isObject(answer) || (answer.tier !== 'standard' && answer.tier !== 'frontier')
    || answer.reason === 'router:unavailable' || !held || !/^[0-8]$/.test(held)) throw new Error('Invalid local decision.');
  return { recommendedTier: answer.tier, heldRequests: Number(held), decisionMs: Math.round(performance.now() - started) };
}

async function trial(binary: string, branch?: Branch) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'phantom-recovery-')));
  const folder = path.join(root, 'project');
  const token = runToken();
  let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  const requests: string[] = [];
  const tiers: Tier[] = [];
  const heldRequests: number[] = [];
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = 0;
  let captured: { state: Prefix; messages: unknown[] } | undefined;
  let invalid = false;
  let capped = false;
  let failures: string[] = [];
  let observed: unknown[] | null = null;
  let previousHold = 0;
  const tierForNextCall = (): Tier => !branch || requests.length < prefix.length ? 'standard'
    : !tiers.length ? branch.choice : previousHold > 0 ? 'frontier' : 'standard';
  try {
    mkdirSync(folder);
    writeFileSync(path.join(folder, task.filename), snapshot, { mode: 0o600 });
    server = await startLocalServer({
      config: {
        log: false, improveAiModel: false, sensitivity: 'balanced',
        accounts: { fixture: { provider: 'fixture', host: null, signIn: null } },
        tiers: { standard: { account: 'fixture', model: 'fixture-standard' }, frontier: { account: 'fixture', model: 'fixture-frontier' } },
      },
      keys: { fixture: 'synthetic' }, endpoints: {}, token, opencode: 'default', connected: true, warn: () => {},
      picker: async (headers, messages, scope) => {
        failures = [];
        observed = classifierHistory(messages, headers.get(editHeader), id => failures.push(id));
        if (!observed || scope?.worker !== 'Main' || scope.kind !== 'primary') invalid = true;
        return { tier: tierForNextCall(), reason: 'fixture:recovery' };
      },
      fetchChatCompletions: async (_url, init) => {
        const stop = () => Response.json({ error: { message: 'Stop at the evaluation boundary.' } }, { status: 400 });
        if (invalid || !observed || (captured && !branch)) return stop();
        invalid = true;
        const body = JSON.parse(String(init.body));
        const tier = tierForNextCall();
        if (body.model !== 'fixture-' + tier) return stop();
        const cap = Math.min(body.max_tokens ?? Infinity, body.max_completion_tokens ?? Infinity, outputTokensPerRequest);
        if (!Number.isInteger(cap) || cap < 1) return stop();
        delete body.max_completion_tokens;
        body.max_tokens = cap;
        const respond = (tool: ReturnType<typeof edit> | null) => {
          const reply = fixtureResponse(body.model, tool, body.max_tokens);
          invalid = false;
          return reply;
        };
        if (!captured) {
          const step = requests.length;
          requests.push(digest(normalized({ ...body, model: 'phantom' }, root)));
          if (step < prefix.length) return respond(prefix[step]);
          const state = checkpoint(folder, requests, failures);
          const messages = JSON.parse(normalized(observed, root));
          if (branch) verifyReplay(state, branch.saved);
          captured = { state, messages };
          if (!branch) { invalid = false; return stop(); }
          started = performance.now();
          timer = setTimeout(() => abort.abort(), state.remainingMs);
        }
        if (!branch || tiers.length >= captured.state.remainingAttempts) { invalid = false; capped = true; return stop(); }
        const initial = !tiers.length;
        tiers.push(tier);
        previousHold = initial ? branch.saved.data.heldRequests : Math.max(0, previousHold - 1);
        heldRequests.push(previousHold);
        const tool = branch.repairs ? edit('repair', partial, fixed) : edit('retry', 'missing rate C', 'unused');
        return respond(initial ? tool : null);
      },
    });
    const exit = await runOpenCode(binary, root, folder, server.url, token, true, 60_000, abort.signal);
    await server.close();
    server = undefined;
    if (invalid || !captured) throw new Error('Recovery did not reach a verified checkpoint.');
    if (!branch) return { capture: captured };
    return { arm: {
      choice: branch.choice, checkpointId: branch.saved.data.id, grade: gradeTask(folder), exit: capped ? 'capped' : exit,
      providerAttempts: tiers.length, costMicroUsd: tiers.reduce((sum, tier) => sum + fixtureCharge('fixture-' + tier), 0),
      elapsedMs: Math.round(performance.now() - started), decisionMs: 0, tiers, heldRequests,
    } };
  } finally {
    clearTimeout(timer);
    try { await server?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    opencode: { type: 'string' }, 'tier-url': { type: 'string' }, case: { type: 'string', default: 'handoff' },
  } });
  const repairs = recoveryCase(values.case);
  const endpoint = values['tier-url'] === undefined ? undefined : localTierURL(values['tier-url']);
  const binary = values.opencode ?? 'opencode';
  const version = await openCodeVersion(binary);
  const { capture } = await trial(binary);
  if (!capture) throw new Error('Missing capture.');
  const saved = seal(capture.state, await recommendation(endpoint, capture.messages));
  const arms = [];
  for (const choice of TIERS) {
    const { arm } = await trial(binary, { choice, saved, repairs: repairs[choice] });
    if (!arm) throw new Error('Missing continuation.');
    arms.push(arm);
  }
  const report = {
    schema: 1, runId: randomUUID(), task: task.id, opencodeVersion: version, inference: 'synthetic', method: 'verified-prefix-replay',
    case: values.case, classifier: endpoint ? 'loopback' : 'scripted', checkpoint: saved.data, arms,
  };
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (arms.some(arm => arm.exit !== 'completed')) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch(() => {
    process.stderr.write('Recovery evaluation stopped before a verified pair was available.\n');
    process.exitCode = 1;
  });
}
