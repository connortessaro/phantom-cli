import { describe, expect, it } from 'vitest';
import { loadCatalog, parseCatalog } from '../../src/catalog/catalog.mts';
import { chatCompletionsUrl, howToConnect, modelProblem, phantomModelAfterAccount, phantomRouterName, phantomRouterNamed, splitTarget } from '../../src/local/accounts.mts';
import { PROVIDER_GROUPS } from '../helpers/catalog.ts';
import { tenv } from '../helpers/env.ts';

const CATALOG = parseCatalog(PROVIDER_GROUPS);

describe('howToConnect: what phantom knows about connecting each provider', () => {
  it('a provider whose models speak Chat Completions at a full URL takes a key, read first from its first keyEnv name', () => {
    expect(howToConnect(CATALOG, 'deepseek')).toEqual({ by: 'key', defaultEnv: 'DEEPSEEK_API_KEY' });
    expect(howToConnect(CATALOG, 'openai')).toEqual({ by: 'key', defaultEnv: 'OPENAI_API_KEY' });
  });

  it('takes a key with no variable to read when the first name is no variable name, or there is none', () => {
    expect(howToConnect(CATALOG, '302ai')).toEqual({ by: 'key', defaultEnv: null });
    expect(howToConnect(CATALOG, 'no-env')).toEqual({ by: 'key', defaultEnv: null });
  });

  it('the ChatGPT plan signs in with ChatGPT, and the other plans not yet', () => {
    expect(howToConnect(CATALOG, 'openai-chatgpt')).toEqual({ by: 'chatgpt-sign-in' });
    for (const plan of ['github-copilot', 'openai-codex', 'gitlab']) expect(howToConnect(CATALOG, plan)).toEqual({ by: 'nothing-yet', why: 'plan-later' });
  });

  it('refuses a provider with no Chat Completions, one whose base URL holds a placeholder, and one the catalog lacks', () => {
    expect(howToConnect(CATALOG, 'perplexity-agent')).toEqual({ by: 'nothing-yet', why: 'no-chat-completions' });
    expect(howToConnect(CATALOG, 'azure')).toEqual({ by: 'nothing-yet', why: 'placeholder' });
    expect(howToConnect(CATALOG, 'nobody')).toEqual({ by: 'nothing-yet', why: 'not-in-catalog' });
    expect(howToConnect(CATALOG, 'constructor')).toEqual({ by: 'nothing-yet', why: 'not-in-catalog' });
  });
});

describe('chatCompletionsUrl: where the relay sends a target', () => {
  it("1. a listed model: its own base URL, with /chat/completions added", () => {
    expect(chatCompletionsUrl(CATALOG, 'deepseek', 'deepseek-v4-flash')).toEqual({ url: 'https://api.deepseek.com/chat/completions' });
    expect(chatCompletionsUrl(CATALOG, 'fireworks-ai', 'c')).toEqual({ url: 'https://other.fireworks.ai/v1/chat/completions' });
  });

  it('2. a listed model without Chat Completions stops with local_model_api', () => {
    expect(chatCompletionsUrl(CATALOG, 'openai', 'gpt-5-pro')).toMatchObject({ code: 'local_model_api' });
  });

  it("3. a model the catalog lacks: the base URL most of the provider's models list", () => {
    expect(chatCompletionsUrl(CATALOG, 'fireworks-ai', 'not-listed-yet')).toEqual({ url: 'https://api.fireworks.ai/inference/v1/chat/completions' });
  });

  it('4. a base URL holding a placeholder stops with local_provider_address', () => {
    expect(chatCompletionsUrl(CATALOG, 'azure', 'gpt-x')).toMatchObject({ code: 'local_provider_address' });
  });

  it('5. a base URL that is neither https nor on this computer stops with local_provider_address', () => {
    expect(chatCompletionsUrl(CATALOG, 'plain-http', 'm')).toMatchObject({ code: 'local_provider_address' });
    expect(chatCompletionsUrl(CATALOG, 'lmstudio', 'local-model')).toEqual({ url: 'http://127.0.0.1:1234/v1/chat/completions' });
  });

  it("refuses a provider howToConnect refuses, with the same codes", () => {
    expect(chatCompletionsUrl(CATALOG, 'perplexity-agent', 'sonar-agent')).toMatchObject({ code: 'local_provider_api' });
    expect(chatCompletionsUrl(CATALOG, 'github-copilot', 'gpt-copilot')).toMatchObject({ code: 'local_provider_plan' });
    expect(chatCompletionsUrl(CATALOG, 'nobody', 'm')).toMatchObject({ code: 'local_provider_unknown' });
  });

  it("the bundled snapshot keeps today's URLs for the Gateway and the Z.ai coding plan", () => {
    const bundled = loadCatalog(tenv());
    expect(chatCompletionsUrl(bundled, 'vercel', 'anthropic/claude-sonnet-5.5')).toEqual({ url: 'https://ai-gateway.vercel.sh/v1/chat/completions' });
    expect(chatCompletionsUrl(bundled, 'vercel', 'maker/not-in-the-catalog-yet')).toEqual({ url: 'https://ai-gateway.vercel.sh/v1/chat/completions' });
    expect(chatCompletionsUrl(bundled, 'zai-coding-plan', 'glm-5.4')).toEqual({ url: 'https://api.z.ai/api/coding/paas/v4/chat/completions' });
  });
});

describe('the Phantom AI router names', () => {
  it('phantom, phantom:free and phantom:zdr name the three routers, the ids read as themselves, and any other model keeps its id', () => {
    expect(phantomRouterName('phantom')).toBe('phantom');
    expect(phantomRouterName('phantom:free')).toBe('phantom:free');
    expect(phantomRouterName('phantom:private')).toBe('phantom:zdr');
    expect(phantomRouterName('anthropic/claude-haiku-5.5')).toBe('anthropic/claude-haiku-5.5');
    expect(phantomRouterName('phantom:zdr')).toBe('phantom:zdr');
    expect(phantomRouterNamed('phantom:zdr')).toBe('phantom:private');
    expect(phantomRouterNamed('phantom:private')).toBe('phantom:private');
  });

  it('the ids and names a phantom before the rename saved read as the new ones', () => {
    expect(phantomRouterName('phantom-1')).toBe('phantom');
    expect(phantomRouterName('phantom-1:free')).toBe('phantom:free');
    expect(phantomRouterName('phantom-1:private')).toBe('phantom:zdr');
    expect(phantomRouterNamed('phantom-1')).toBe('phantom');
    expect(phantomRouterNamed('phantom-1:free')).toBe('phantom:free');
    expect(phantomRouterNamed('phantom-1:private')).toBe('phantom:private');
    expect(phantomRouterNamed('PHANTOM-1:PRIVATE')).toBe('phantom:private');
    expect(phantomRouterNamed('phantom-1:zdr')).toBeUndefined();
  });

  it('what follows a Phantom AI account name is nothing, free or zdr for a router, and otherwise a model id as typed', () => {
    expect(phantomModelAfterAccount('')).toBe('phantom');
    expect(phantomModelAfterAccount('free')).toBe('phantom:free');
    expect(phantomModelAfterAccount('zdr')).toBe('phantom:private');
    expect(phantomModelAfterAccount('phantom:free')).toBe('phantom:free');
    expect(phantomModelAfterAccount('private')).toBe('private');
  });

  it('an account:model splits at its first colon, a bare name has no model, and a colon at either end is no target', () => {
    expect(splitTarget('zai:glm-5.4')).toEqual({ name: 'zai', model: 'glm-5.4' });
    expect(splitTarget('phantom:phantom:free')).toEqual({ name: 'phantom', model: 'phantom:free' });
    expect(splitTarget('phantom')).toEqual({ name: 'phantom', model: '' });
    expect(splitTarget(':free')).toBeNull();
    expect(splitTarget('phantom:')).toBeNull();
  });

  it('a Phantom AI model is a router id or a vendor/model id, and the problem names the three short names', () => {
    expect(modelProblem('phantom', 'phantom:private')).toBeNull();
    expect(modelProblem('phantom', 'anthropic/claude-haiku-5.5')).toBeNull();
    expect(modelProblem('phantom', 'phantom:zdr')).toBe('use phantom, phantom:free, phantom:zdr or a vendor/model id for Phantom AI');
    expect(modelProblem('zai-coding-plan', 'phantom:zdr')).toBeNull();
  });
});
