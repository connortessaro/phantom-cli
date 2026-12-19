import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { cpSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { approveConnection, reviewConnection } from '../../src/bridge/connection.mts';
import { writeLocalConfig } from '../../src/local/config.mts';
import { PLANS, plansEnv } from '../workspace/helpers.ts';
import { changeRoutingMode } from '../../src/bridge/mode.mts';
import { activityText, localActivity, trackSession } from '../../src/bridge/live.mts';
import { api, modelsDevCatalog, modelsDevModel, modelsDevProvider, saveCatalog } from '../helpers/catalog.ts';
import { cleanDirs, cli, tenv } from '../helpers/env.ts';
import { requestRecord } from '../helpers/request-record.ts';

afterEach(() => {
  vi.useRealTimers();
  cleanDirs();
});

describe('connected session activity', () => {
  it('keeps overlapping sessions separate, omits private content and expires stale reports', async () => {
    vi.useFakeTimers();
    const env = tenv();
    const live = path.join(env.PHANTOM_STATE_DIR!, 'live');
    let connected = true;
    const first = trackSession(env, 'codex', '/unrelated/client', () => connected, () => {});
    const second = trackSession(env, 'codex', '/other/client', () => true, () => {});
    const current = () => activityText(localActivity(env));
    try {
      expect(current()).toContain('Waiting for first request');
      expect(current()).not.toContain('Routing');
      expect(statSync(live).mode & 0o777).toBe(0o700);
      for (const file of readdirSync(live)) expect(statSync(path.join(live, file)).mode & 0o777).toBe(0o600);
      first.pending(1);
      expect(current().match(/Routing/g)).toHaveLength(1);
      first.record(requestRecord({ model: 'sk-phantom-verysecret', reason: 'router:dimensions' }));
      second.record(requestRecord({ outcome: 'stream-failed' }));
      first.pending(0);
      const data = localActivity(env);
      expect(data.sessions).toHaveLength(2);
      expect(data.sessions[0].id).not.toBe(data.sessions[1].id);
      expect(JSON.stringify(data)).not.toMatch(/verysecret|unrelated|other|"(?:signals|conversation|messages)":/);
      expect(current()).toContain('Idle');
      expect(current()).toContain('Request failed');
      expect(current()).toContain('a routine step');
      first.record(requestRecord({ model: 'fixture-frontier', reason: 'router:dimensions' }), 'frontier');
      expect(localActivity(env).sessions.find(({ last }) => last?.model === 'fixture-frontier')?.last).toMatchObject({
        tier: 'Frontier',
        explanation: 'The Standard provider refused its key, so PHANTOM tried Frontier.',
      });
      expect(localActivity(env, Date.now() + 10000).sessions).toEqual([]);
      changeRoutingMode(env, 'pause');
      expect(first.blocked()).toContain('paused');
      expect(current()).toContain('Paused');
      changeRoutingMode(env, 'resume');
      expect(first.blocked()).toBeNull();
      connected = false;
      vi.advanceTimersByTime(12000);
      expect(first.blocked()).toContain('disconnected');
      expect(current()).toContain('Disconnected');
      expect(second.blocked()).toBeNull();
      first.close();
      first.close();
      first.pending(0);
      writeFileSync(path.join(live, 'bbbbbbbbbbbbbbbb.json'), '{');
      writeFileSync(path.join(live, 'foreign'), 'none');
      expect(localActivity(env).sessions).toHaveLength(1);
    } finally {
      first.close();
      second.close();
    }
    expect(current()).toContain('No connected sessions');
  });

  it('rejects stale reviews and preserves the previous Frontier limit when reviewing again', async () => {
    const env = plansEnv();
    const original = reviewConnection(env, 'codex', 2);
    approveConnection(env, original);
    approveConnection(env, original);
    const status = async () => (await cli(['status', '--local'], env)).json();
    expect(await status()).toMatchObject({ enabled_here: ['codex'], needs_review_here: [] });
    writeLocalConfig(env, { ...PLANS, sensitivity: 'strict' });
    expect(await status()).toMatchObject({ enabled_here: [], needs_review_here: ['codex'] });
    expect(() => approveConnection(env, original)).toThrow('settings changed');
    const reviewedAgain = reviewConnection(env, 'codex');
    expect(reviewedAgain.frontierLimit).toBe(2);
    const confirmation = await cli(['connect', 'codex', '--confirm'], env);
    expect(confirmation.out).toContain('2 Frontier attempts per launch');
    expect(reviewConnection(env, 'codex').frontierLimit).toBe(2);
    expect(await status()).toMatchObject({ enabled_here: ['codex'], needs_review_here: [] });
    expect((await cli(['connect', 'codex', '--frontier-limit', 'unlimited', '--confirm'], env)).code).toBe(0);
    expect(reviewConnection(env, 'codex').frontierLimit).toBeNull();
  });

  it('binds consent to the selected model endpoint before and after the account is pinned', async () => {
    const env = tenv();
    const modelAt = (name: string, base: string) => modelsDevModel(name, api({ 'chat-completions': base }));
    const catalog = (endpoint: string) => modelsDevCatalog(modelsDevProvider('fixture', [
      modelAt('a', 'https://api.example.test/v1'),
      modelAt('b', 'https://api.example.test/v1'),
      modelAt('selected', endpoint),
    ]));
    const tier = { account: 'fixture', model: 'selected' };
    const account = { provider: 'fixture', signIn: { from: 'env' as const, name: 'FIXTURE_API_KEY' }, host: null };
    const config = { ...PLANS, accounts: { fixture: account }, tiers: { standard: tier, frontier: tier } };
    saveCatalog(env, catalog('https://selected.example.test/v1'));
    writeLocalConfig(env, config);
    const original = reviewConnection(env, 'codex');
    approveConnection(env, original);
    writeLocalConfig(env, { ...config, accounts: { fixture: { ...account, host: 'https://selected.example.test' } } });
    expect(reviewConnection(env, 'codex').fingerprint).toBe(original.fingerprint);
    const nextProcess = tenv();
    cpSync(path.join(env.PHANTOM_STATE_DIR!, 'connections'), path.join(nextProcess.PHANTOM_STATE_DIR!, 'connections'), { recursive: true });
    writeLocalConfig(nextProcess, config);
    saveCatalog(nextProcess, catalog('https://selected.example.test/v2'));
    expect((await cli(['status', '--local'], nextProcess)).json()).toMatchObject({ enabled_here: [], needs_review_here: ['codex'] });
  });

  it('supports both output formats for provider detection and folder approvals', async () => {
    const env = plansEnv({ OPENAI_API_KEY: 'fixture-private-key' });
    const detected = await cli(['connect', '--json'], env);
    expect(detected.json().detected_providers).toContain('OpenAI');
    expect(detected.out).not.toContain('fixture-private-key');
    expect((await cli(['connect', '--table'], env)).out).toContain('Detected provider variables');

    const status = async () => (await cli(['status', '--local', '--json'], env)).json();
    const preview = await cli(['connect', 'codex', '--json', '--frontier-limit=2'], env, { isTTY: true, stdoutIsTTY: true });
    expect(preview.json()).toMatchObject({ agent: 'codex', approved: false, standard: 'zai:glm-5.4', frontier_limit: 2 });
    expect((await status()).enabled_here).toEqual([]);
    const args = ['connect', 'codex', '--frontier-limit', '2', '--confirm', '--json'];
    const confirmed = await cli(args, env);
    expect(confirmed.json()).toMatchObject({ agent: 'codex', approved: true, frontier_limit: 2 });
    expect((await cli(args, env)).json()).toEqual(confirmed.json());
    expect((await status()).enabled_here).toEqual(['codex']);

    expect((await cli(['disconnect', 'codex', '--json', 'extra'], env)).error().code).toBe('connection_usage');
    expect((await status()).enabled_here).toEqual(['codex']);
    const disconnected = await cli(['disconnect', 'codex', '--json'], env);
    expect(disconnected.json()).toMatchObject({ agent: 'codex', approved: false });
    expect((await cli(['disconnect', 'codex', '--json'], env)).json()).toEqual(disconnected.json());
    expect((await status()).enabled_here).toEqual([]);
    expect((await cli(['connect', 'codex', '--confirm', '--table'], env)).out).toContain('Enabled here');
    expect((await cli(['disconnect', 'codex', '--table'], env)).out).toContain('Disconnected codex here.');
  });

  it('previews known providers without reading out their values and validates commands', async () => {
    const env = tenv({ OPENAI_API_KEY: 'private-credential', AI_GATEWAY_API_KEY: 'other-secret' });
    const detected = await cli(['connect'], env);
    expect(detected.out).toContain('Detected provider variables');
    expect(detected.out).not.toMatch(/private-credential|other-secret/);
    expect((await cli(['connect'], tenv())).out).toContain('No supported');
    expect((await cli(['connect', 'codex'], env)).error().code).toBe('local_tiers_missing');
    for (const args of [['connect', 'foo'], ['disconnect', '../outside'], ['pause', 'codex'], ['connect', 'codex', 'else'], ['shell', 'pi']]) {
      expect((await cli(args, env)).code).toBe(1);
    }
    expect((await cli(['shell'], env)).out).toContain('command phantom shell codex -- "$@"');
    expect((await cli(['status', '--local', '--table'], env)).out).toContain('Enabled here · none');
  });
});
