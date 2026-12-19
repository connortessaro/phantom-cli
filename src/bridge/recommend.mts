import { findModel, loadCatalog } from '../catalog/catalog.mts';
import type { Settings } from '../cli/accounts.mts';
import type { Env } from '../core/state.mts';
import { chatCompletionsUrl } from '../local/accounts.mts';
import { NOTHING_SAVED, type LocalConfig } from '../local/config.mts';

const gateway = ['deepseek/deepseek-v4-flash', 'anthropic/claude-sonnet-5.5'] as const;
const pairs = new Map<string, readonly [string, string]>([
  ['vercel', gateway],
  ['openrouter', gateway],
  ['openai', ['gpt-5.4-mini', 'gpt-5.4']],
  ['anthropic', ['claude-haiku-4-5', 'claude-sonnet-4-6']],
  ['deepseek', ['deepseek-v4-flash', 'deepseek-v4-pro']],
  ['zai-coding-plan', ['glm-5.3-flash', 'glm-5.4']],
]);

export function recommendedConfig(env: Env, settings: Settings): LocalConfig | null {
  if (settings.problem || settings.config) return null;
  const catalog = loadCatalog(env);
  for (const provider of settings.providers) {
    const models = pairs.get(provider.kind);
    if (!provider.state.ready || !models?.every((id) => findModel(catalog, provider.kind, id)?.callsTools && 'url' in chatCompletionsUrl(catalog, provider.kind, id))) continue;
    const saved = settings.saved ?? NOTHING_SAVED;
    const account = provider.name;
    return {
      ...saved,
      accounts: { ...saved.accounts, [account]: provider.account },
      tiers: { standard: { account, model: models[0] }, frontier: { account, model: models[1] } },
    };
  }
  return null;
}
