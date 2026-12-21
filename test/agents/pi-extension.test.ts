import { describe, it, expect, afterEach, vi } from 'vitest';
import { pathToFileURL } from 'node:url';
import { AGENTS } from '../../src/agents/command.mts';
import { cleanDirs, tmp } from '../helpers/env.ts';

type Handler = (event: unknown, ctx: unknown) => void;

async function loadExtension(inherited?: string | null) {
  const home = tmp();
  const { args, env } = AGENTS.pi.launch('http://127.0.0.1:1', [], { PATH: '/usr/bin', HOME: home, PHANTOM_PI_PROCESS: 'old' }, tmp(), 'run-token');
  vi.stubEnv('PHANTOM_PI_PROCESS', inherited === undefined ? env.PHANTOM_PI_PROCESS : inherited ?? undefined);
  const extension = (await import(pathToFileURL(args[1]).href)).default as (pi: unknown) => void;
  const handlers: Record<string, Handler> = {};
  const registerProvider = vi.fn();
  extension({ registerProvider, on: (name: string, handler: Handler) => (handlers[name] = handler) });
  const ui = { setStatus: vi.fn(), notify: vi.fn() };
  const ctx = { hasUI: true, ui };
  const answer = (headers: Record<string, string>) => handlers.after_provider_response({ status: 200, headers }, ctx);
  return { handlers, registerProvider, ui, ctx, answer };
}

afterEach(() => {
  vi.unstubAllEnvs();
  cleanDirs();
});

describe("phantom pi's extension: what pi shows while phantom answers", () => {
  it('registers the phantom provider', async () => {
    const { registerProvider } = await loadExtension();
    expect(registerProvider).toHaveBeenCalledWith('phantom', expect.objectContaining({ api: 'openai-completions', apiKey: '$PHANTOM_AGENT_TOKEN' }));
  });

  it.each(['session_compact','session_compact_failed','session_shutdown','agent_start','abort'])(
    'marks only local PHANTOM requests during compaction and clears them on %s', async stop => {
      const { handlers } = await loadExtension();
      const headers: Record<string, string> = { 'x-phantom-pi-process': 'main' };
      const label = 'x-phantom-pi-phase';
      const signal = new AbortController();
      const send = (values = headers, provider = 'phantom') =>
        handlers.before_provider_headers({ headers: values }, { model: { provider } });
      send();
      expect(headers[label]).toBeUndefined();
      handlers.session_before_compact({ signal: signal.signal }, {});
      const other = { 'x-phantom-pi-process': 'another' };
      send(other);
      send(headers, 'other');
      expect(other).not.toHaveProperty(label);
      expect(headers[label]).toBeUndefined();
      for (let i = 0; i < 2; i++) {
        send();
        expect(headers[label]).toBe('compaction');
      }
      if (stop === 'abort') signal.abort();
      else handlers[stop]({}, {});
      send();
      expect(headers[label]).toBeUndefined();
    });

  it('keeps one opaque worker ID per Pi process through reload and assigns nested processes a new ID', async () => {
    const provider = async (inherited?: string | null) => (await loadExtension(inherited)).registerProvider.mock.calls[0][1];
    expect((await provider()).headers).toEqual({ 'x-phantom-pi-process': 'main' });
    const root = process.env.PHANTOM_PI_PROCESS;
    expect(root).toBe(process.pid + ':main');
    expect((await provider(root)).headers).toEqual({ 'x-phantom-pi-process': 'main' });
    const child = await provider('0:main');
    const childId = child.headers['x-phantom-pi-process'];
    expect(childId).toMatch(/^[a-f0-9-]{36}$/);
    const inherited = process.env.PHANTOM_PI_PROCESS!;
    expect((await provider(inherited)).headers).toEqual(child.headers);
    expect((await provider('0:' + childId)).headers).not.toEqual(child.headers);
    expect((await provider('0:main')).headers).not.toEqual(child.headers);
    for (const invalid of [null, '0:unknown', '0:private', 'abc:main', '0:main:extra']) {
      expect((await provider(invalid)).headers).toEqual({ 'x-phantom-pi-process': 'unknown' });
    }
  });

  it("puts each answer's status line in pi's footer", async () => {
    const { ui, answer } = await loadExtension();
    answer({ 'x-phantom-local-status': 'phantom: Standard, glm-5.4 on zai, a routine step' });
    answer({ 'x-phantom-local-status': 'phantom: Frontier, gpt-6.1-sol on chatgpt, a hard step' });
    expect(ui.setStatus.mock.calls).toEqual([
      ['phantom', 'phantom: Standard, glm-5.4 on zai, a routine step'],
      ['phantom', 'phantom: Frontier, gpt-6.1-sol on chatgpt, a hard step'],
    ]);
    expect(ui.notify).not.toHaveBeenCalled();
  });

  it('shows each problem loudly once, and the same one again only after 10 minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T10:00:00Z'));
    try {
      const { ui, answer } = await loadExtension();
      const fallbackNotice = 'phantom: zai answered 429, so Standard used its fallback, a/b on gw.';
      const errorNotice = 'phantom: Standard (glm-5.4 on zai) answered 500.';
      const fallback = { 'x-phantom-local-status': 'phantom: Standard, a/b on gw (fallback), a routine step', 'x-phantom-local-notice': fallbackNotice };
      const plain = { 'x-phantom-local-status': 'phantom: Standard, glm-5.4 on zai, a routine step' };
      answer(fallback);
      answer(plain);
      answer(fallback);
      answer({ ...plain, 'x-phantom-local-notice': errorNotice });
      vi.setSystemTime(new Date('2026-11-30T10:09:59Z'));
      answer(fallback);
      vi.setSystemTime(new Date('2026-11-30T10:10:01Z'));
      answer(fallback);
      expect(ui.notify.mock.calls).toEqual([
        [fallbackNotice, 'warning'],
        [errorNotice, 'warning'],
        [fallbackNotice, 'warning'],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the footer alone for another provider's answer, and clears it when the model moves off phantom", async () => {
    const { ui, answer, handlers, ctx } = await loadExtension();
    answer({ 'x-phantom-local-status': 'phantom: Standard, glm-5.4 on zai, a routine step' });
    answer({ 'content-type': 'text/event-stream' });
    expect(ui.setStatus).toHaveBeenCalledTimes(1);
    handlers.model_select({ model: { provider: 'phantom', id: 'phantom' } }, ctx);
    expect(ui.setStatus).toHaveBeenCalledTimes(1);
    handlers.model_select({ model: { provider: 'anthropic', id: 'claude-opus-5-5' } }, ctx);
    expect(ui.setStatus).toHaveBeenLastCalledWith('phantom', undefined);
  });

  it('does nothing without a UI (pi -p)', async () => {
    const { ui, handlers } = await loadExtension();
    handlers.after_provider_response({ status: 200, headers: { 'x-phantom-local-status': 's', 'x-phantom-local-notice': 'n' } }, { hasUI: false, ui });
    handlers.model_select({ model: { provider: 'other', id: 'x' } }, { hasUI: false, ui });
    expect(ui.setStatus).not.toHaveBeenCalled();
    expect(ui.notify).not.toHaveBeenCalled();
  });
});

it('binds Pi shell exits to the last tool and clears them on an unrelated call, failure or new task', async () => {
  const { handlers } = await loadExtension();
  const headers: Record<string, string> = { 'x-phantom-pi-process': 'main' };
  const label = 'x-phantom-pi-check-exit';
  function signal(event: object, provider = 'phantom') {
    handlers.tool_result({ toolName: 'bash', toolCallId: 'call-id', ...event }, {});
    handlers.before_provider_headers({ headers }, { model: { provider } });
    return headers[label];
  }
  const failure = { isError: true, content: [{ type: 'text', text: 'private input\nCommand exited with code 1' }] };
  expect(signal(failure, 'other')).toBeUndefined();
  expect(signal(failure)).toBe('call-id:1');
  expect(signal({ ...failure, isError: false })).toBe('call-id:0');
  expect(signal({ ...failure, toolCallId: 'bad value' })).toBeUndefined();
  expect(signal({ ...failure, content: [{ type: 'text', text: 'Command exited with code 71' }] })).toBeUndefined();
  expect(signal({ ...failure, content: [{ type: 'text', text: 'Command exited with code 1\nother' }] })).toBeUndefined();
  expect(signal({ ...failure, toolName: 'read' })).toBeUndefined();
  expect(signal(failure)).toBe('call-id:1');
  handlers.agent_start({}, {});
  handlers.before_provider_headers({ headers }, { model: { provider: 'phantom' } });
  expect(headers[label]).toBeUndefined();
});
