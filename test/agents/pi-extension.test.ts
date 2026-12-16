import { describe, it, expect, afterEach, vi } from 'vitest';
import { pathToFileURL } from 'node:url';
import { AGENTS } from '../../src/agents/command.mts';
import { cleanDirs, tmp } from '../helpers/env.ts';

type Handler = (event: unknown, ctx: unknown) => void;

async function loadExtension() {
  const home = tmp();
  const { args } = AGENTS.pi.launch('http://127.0.0.1:1', [], { PATH: '/usr/bin', HOME: home }, tmp(), 'run-token');
  const extension = (await import(pathToFileURL(args[1]).href)).default as (pi: unknown) => void;
  const handlers: Record<string, Handler> = {};
  const registerProvider = vi.fn();
  extension({ registerProvider, on: (name: string, handler: Handler) => (handlers[name] = handler) });
  const ui = { setStatus: vi.fn(), notify: vi.fn() };
  const ctx = { hasUI: true, ui };
  const answer = (headers: Record<string, string>) => handlers.after_provider_response({ status: 200, headers }, ctx);
  return { handlers, registerProvider, ui, ctx, answer };
}

afterEach(cleanDirs);

describe("phantom pi's extension: what pi shows while phantom answers", () => {
  it('registers the phantom provider', async () => {
    const { registerProvider } = await loadExtension();
    expect(registerProvider).toHaveBeenCalledWith('phantom', expect.objectContaining({ api: 'openai-completions', apiKey: '$PHANTOM_AGENT_TOKEN' }));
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
