import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { run } from '../../src/cli/run.mts';
import { TELEMETRY_TIMEOUT_MS } from '../../src/cli/telemetry.mts';
import { VERSION } from '../../src/core/version.mts';
import { localConfigPath, readLocalSettings, writeLocalConfig } from '../../src/local/config.mts';
import { STARTER } from '../helpers/fixtures.ts';
import { readFileSync } from 'node:fs';
import { BASE, calls, stubFetch } from '../helpers/fetch.ts';
import { cleanDirs, cli, tenv, type Env } from '../helpers/env.ts';

const realFetch = globalThis.fetch;
const TELEMETRY_URL = `${BASE}/telemetry`;
const SYSTEM = `${process.platform}-${process.arch}`;

let fetchMock: ReturnType<typeof stubFetch>;
const sent = () => calls(fetchMock).filter((call) => call.url === TELEMETRY_URL);

function envWithImproveAiModel(on: boolean, extra: Env = {}): Env {
  const env = tenv(extra);
  writeLocalConfig(env, { ...STARTER, improveAiModel: on });
  return env;
}

beforeEach(() => {
  cleanDirs();
  fetchMock = stubFetch(() => new Response(null, { status: 204 }));
});
afterEach(() => {
  globalThis.fetch = realFetch;
  cleanDirs();
});

describe('telemetry', () => {
  it('sends nothing before local.json exists, or while Improve AI model is off', async () => {
    expect((await cli(['report'], tenv())).code).toBe(0);
    expect((await cli(['settings', 'show'], envWithImproveAiModel(false))).code).toBe(0);
    expect(sent()).toEqual([]);
  });

  it('when Improve AI model is on, sends the command name, this version and the system, and none of the arguments', async () => {
    const env = envWithImproveAiModel(true);
    expect((await cli(['settings', '--sensitivity', 'strict', '--json'], env)).code).toBe(0);
    expect(sent()).toEqual([
      { url: TELEMETRY_URL, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { command: 'settings', version: VERSION, os: SYSTEM } },
    ]);
  });

  it('counts the old name config as settings', async () => {
    await cli(['config', 'show'], envWithImproveAiModel(true));
    expect(sent().map((call) => call.body.command)).toEqual(['settings']);
  });

  it('DO_NOT_TRACK=1 stops it whatever local.json says, and DO_NOT_TRACK=0 does not', async () => {
    await cli(['settings', 'show'], envWithImproveAiModel(true, { DO_NOT_TRACK: '1' }));
    expect(sent()).toEqual([]);
    await cli(['settings', 'show'], envWithImproveAiModel(true, { DO_NOT_TRACK: '0' }));
    expect(sent()).toHaveLength(1);
  });

  it('a command the picker or the workspace runs for a choice sends nothing', async () => {
    const env = envWithImproveAiModel(true);
    const code = await run(['settings', 'show'], env, { stdout: () => {}, stderr: () => {}, fromMenu: true });
    expect(code).toBe(0);
    expect(sent()).toEqual([]);
  });

  it('a send that fails changes neither the output nor the exit code', async () => {
    const env = envWithImproveAiModel(true);
    const quiet = await cli(['settings', 'show', '--json'], env);
    stubFetch((url) => {
      if (url === TELEMETRY_URL) throw new TypeError('fetch failed');
      throw new Error(`unexpected fetch ${url}`);
    });
    const failing = await cli(['settings', 'show', '--json'], env);
    expect(failing.code).toBe(0);
    expect(failing.err).toBe('');
    expect(failing.out).toBe(quiet.out);
  });

  it(`a server that never answers holds a command no longer than ${TELEMETRY_TIMEOUT_MS} ms`, async () => {
    stubFetch((_url, init) => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason))));
    const started = Date.now();
    const result = await cli(['settings', 'show'], envWithImproveAiModel(true));
    expect(result.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(TELEMETRY_TIMEOUT_MS + 1000);
  });
});

describe('phantom settings --improve-ai-model', () => {
  it('on and off write local.json, and show reports it', async () => {
    const env = tenv({ PHANTOM_API_KEY: 'sk-phantom-planted-improve-ai-model' });
    expect((await cli(['settings', '--improve-ai-model', 'on', '--json'], env)).json().improve_ai_model).toBe(true);
    expect(readLocalSettings(env).improveAiModel).toBe(true);
    expect((await cli(['settings', 'show', '--json'], env)).json().improve_ai_model.on).toBe(true);
    expect((await cli(['settings', '--improve-ai-model', 'off', '--json'], env)).json().improve_ai_model).toBe(false);
    expect(readLocalSettings(env).improveAiModel).toBe(false);
  });

  it('refuses any other value and leaves local.json as it was', async () => {
    const env = envWithImproveAiModel(false);
    const before = readFileSync(localConfigPath(env), 'utf8');
    const result = await cli(['settings', '--improve-ai-model', 'yes'], env);
    expect(result.code).toBe(1);
    expect(result.error().code).toBe('local_setup_usage');
    expect(readFileSync(localConfigPath(env), 'utf8')).toBe(before);
  });
});
