import { catalogFile } from '../../src/catalog/catalog.mts';
import { writePrivate } from '../../src/core/state.mts';
import type { Env } from './env.ts';

export function modelsDevModel(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    type: 'chat',
    name: id.toUpperCase(),
    modalities: { input: ['text'], output: ['text'] },
    capabilities: { tools: { supported: true } },
    limit: { context: 200_000 },
    api: { 'chat-completions': { base_url: 'https://api.example.test/v1' } },
    recommended_api: 'chat-completions',
    ...extra,
  };
}

export function modelsDevProvider(id: string, models: Record<string, unknown>[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name: `Provider ${id}`, env: [`${id.toUpperCase().replaceAll('-', '_')}_API_KEY`], models: Object.fromEntries(models.map((m) => [m.id, m])), ...extra };
}

export function modelsDevCatalog(...providers: Record<string, unknown>[]): Record<string, unknown> {
  return Object.fromEntries(providers.map((p) => [p.id, p]));
}

export const fillerProviders = (count: number) => Array.from({ length: count }, (_, k) => modelsDevProvider(`filler-${k}`, [modelsDevModel(`filler-model-${k}`)]));

export const IMAGE_INPUT = { modalities: { input: ['text', 'image/png', 'image/jpeg'], output: ['text'] } };

const ZAI_PLAN_API = { api: { 'chat-completions': { base_url: 'https://api.z.ai/api/coding/paas/v4' } } };

export const ZAI_PLAN = modelsDevProvider('zai-coding-plan', [modelsDevModel('glm-5.4', ZAI_PLAN_API), modelsDevModel('glm-5.3', ZAI_PLAN_API), modelsDevModel('glm-5.3-flash', { ...IMAGE_INPUT, ...ZAI_PLAN_API })], {
  name: 'Z.AI Coding Plan',
  env: ['ZHIPU_API_KEY'],
});

export function saveCatalog(env: Env, catalog: Record<string, unknown>, saved: { fetchedAt?: number; etag?: string | null } = {}): void {
  writePrivate(env, catalogFile(env), JSON.stringify({ fetchedAt: saved.fetchedAt ?? Date.now(), etag: saved.etag ?? null, catalog }));
}

export const api = (apis: Record<string, string>) => ({ api: Object.fromEntries(Object.entries(apis).map(([name, url]) => [name, { base_url: url }])) });

export const PROVIDER_GROUPS = modelsDevCatalog(
  modelsDevProvider('deepseek', [modelsDevModel('deepseek-v4-flash', api({ 'chat-completions': 'https://api.deepseek.com' }))], { env: ['DEEPSEEK_API_KEY'] }),
  modelsDevProvider('302ai', [modelsDevModel('some-model', api({ 'chat-completions': 'https://api.302.ai/v1' }))], { env: ['302AI_API_KEY'] }),
  modelsDevProvider('no-env', [modelsDevModel('m', api({ 'chat-completions': 'https://api.no-env.test/v1' }))], { env: [] }),
  modelsDevProvider(
    'openai',
    [modelsDevModel('gpt-chat', api({ 'chat-completions': 'https://api.openai.com/v1' })), modelsDevModel('gpt-5-pro', { ...api({ responses: 'https://api.openai.com/v1' }), recommended_api: 'responses' })],
    { env: ['OPENAI_API_KEY'] },
  ),
  modelsDevProvider('perplexity-agent', [modelsDevModel('sonar-agent', { ...api({ responses: 'https://api.perplexity.ai/v1' }), recommended_api: 'responses' })]),
  modelsDevProvider('azure', [modelsDevModel('gpt-x', api({ 'chat-completions': 'https://${AZURE_RESOURCE_NAME}.openai.azure.com/openai/v1' }))], { env: ['AZURE_RESOURCE_NAME', 'AZURE_API_KEY'] }),
  modelsDevProvider('github-copilot', [modelsDevModel('gpt-copilot', api({ 'chat-completions': 'https://api.githubcopilot.com' }))]),
  modelsDevProvider('openai-chatgpt', [modelsDevModel('gpt-6.1-sol', { ...api({ responses: 'https://chatgpt.com/backend-api/codex' }), recommended_api: 'responses' })]),
  modelsDevProvider('fireworks-ai', [
    modelsDevModel('a', api({ 'chat-completions': 'https://api.fireworks.ai/inference/v1' })),
    modelsDevModel('b', api({ 'chat-completions': 'https://api.fireworks.ai/inference/v1' })),
    modelsDevModel('c', api({ 'chat-completions': 'https://other.fireworks.ai/v1' })),
  ]),
  modelsDevProvider('lmstudio', [modelsDevModel('local-model', api({ 'chat-completions': 'http://127.0.0.1:1234/v1' }))]),
  modelsDevProvider('plain-http', [modelsDevModel('m', api({ 'chat-completions': 'http://api.plain-http.test/v1' }))]),
  modelsDevProvider('zai', [modelsDevModel('glm-5.4', api({ 'chat-completions': 'https://api.z.ai/api/paas/v4' }))], { name: 'Z.AI', env: ['ZHIPU_API_KEY'] }),
  ZAI_PLAN,
  modelsDevProvider('wafer.ai', [modelsDevModel('wafer-model', api({ 'chat-completions': 'https://pass.wafer.ai/v1' }))], { name: 'Wafer', env: ['WAFER_API_KEY'] }),
);
