import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { checkpoint, localTierURL, recoveryCase, seal, verifyReplay } from '../../scripts/recovery-eval.mts';
import { fixtureResponse, snapshot, task } from '../../scripts/task-eval-fixture.mts';
import { runOpenCode } from '../../scripts/task-eval-opencode.mts';
import { cleanDirs, tmp } from '../helpers/env.ts';

afterEach(cleanDirs);

const [ordinary, expedited, international] = JSON.parse(snapshot);
const partial = JSON.stringify([international, ordinary, expedited], null, 2) + '\n';
const prefix = ['start', 'partial', 'missing1', 'missing2'];
const failures = ['missing1', 'missing2'];
const decision = { heldRequests: 2, recommendedTier: 'frontier', decisionMs: 12 } as const;

function workspace() {
  const folder = tmp();
  writeFileSync(path.join(folder, task.filename), partial);
  return folder;
}

it('covers all four scripted repair outcomes and rejects unknown cases', () => {
  expect(recoveryCase('handoff')).toEqual({ standard: false, frontier: true });
  expect(recoveryCase('retry')).toEqual({ standard: true, frontier: false });
  expect(recoveryCase('both')).toEqual({ standard: true, frontier: true });
  expect(recoveryCase('neither')).toEqual({ standard: false, frontier: false });
  expect(() => recoveryCase('unknown')).toThrow('Invalid recovery case');
});

it('verifies repeated restores in independent workspaces and keeps timing and route out of checkpoint identity', () => {
  const seed = workspace();
  const state = checkpoint(seed, prefix, failures);
  const saved = seal(state, decision);
  const alternative = seal(state, { recommendedTier: 'standard', heldRequests: 0, decisionMs: 1 });
  expect(saved.data.id).toEqual(alternative.data.id);
  expect(saved.integrity).not.toEqual(alternative.integrity);
  for (let i = 0; i < 2; i++) {
    const folder = workspace();
    const restored = checkpoint(folder, prefix, failures);
    expect(() => verifyReplay(restored, saved)).not.toThrow();
    expect(() => verifyReplay(restored, saved)).not.toThrow();
    writeFileSync(path.join(folder, task.filename), snapshot);
    expect(() => checkpoint(folder, prefix, failures)).toThrow('workspace');
    expect(readFileSync(path.join(seed, task.filename), 'utf8')).toEqual(partial);
  }
});

it('rejects drift in tool history, files, remaining limits, and saved routing state', () => {
  const folder = workspace();
  const state = checkpoint(folder, prefix, failures);
  const saved = seal(state, decision);
  const drift = checkpoint(folder, [...prefix.slice(0, -1), 'changed'], failures);
  expect(() => verifyReplay(drift, saved)).toThrow('mismatch');
  expect(() => verifyReplay({ ...state, remainingAttempts: state.remainingAttempts + 1 }, saved)).toThrow('mismatch');
  for (const change of [{ heldRequests: 0 }, { recommendedTier: 'standard' as const }, { remainingMs: 1 }, { id: 'changed' }]) {
    expect(() => verifyReplay(state, { ...saved, data: { ...saved.data, ...change } })).toThrow('mismatch');
  }
  expect(() => checkpoint(folder, prefix.slice(1), failures)).toThrow('history');
  expect(() => checkpoint(folder, prefix, ['missing1', 'wrong'])).toThrow('history');
  writeFileSync(path.join(folder, 'unrelated'), 'drift');
  expect(() => checkpoint(folder, prefix, failures)).toThrow('workspace');
  const symlink = tmp();
  symlinkSync(path.join(folder, task.filename), path.join(symlink, task.filename));
  expect(() => checkpoint(symlink, prefix, failures)).toThrow('workspace');
});

it('only allows a loopback decision fixture and enforces the synthetic completion allowance', () => {
  expect(localTierURL('http://127.0.0.1:1234/v1/tier').hostname).toBe('127.0.0.1');
  for (const value of ['https://example.com/tier', 'http://127.0.0.1:123@outside.invalid', 'http://user:x@127.0.0.1:8080', 'http://127.0.0.1:8080?key=x']) {
    expect(() => localTierURL(value)).toThrow();
  }
  expect(() => fixtureResponse('fixture-standard', null, 4)).toThrow('token limit');
  expect(fixtureResponse('fixture-standard', null, 5).status).toBe(200);
});

it('interrupts a continuation without losing the partial edit or grading it as a repair', async () => {
  const folder = workspace();
  const root = tmp();
  const binary = path.join(root, 'sleeping-fixture');
  writeFileSync(binary, '#!/usr/bin/env node\nsetTimeout(() => {}, 60000);\n', { mode: 0o700 });
  const before = checkpoint(folder, prefix, failures);
  const exit = await runOpenCode(binary, root, folder, 'http://127.0.0.1:9', 'synthetic', true, 5000, AbortSignal.timeout(100));
  expect(exit).toBe('timeout');
  expect(checkpoint(folder, prefix, failures)).toEqual(before);
});
