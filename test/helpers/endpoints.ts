import { loadCatalog } from '../../src/catalog/catalog.mts';
import { chatCompletionsUrl } from '../../src/local/accounts.mts';
import { isPlanAccount, TIERS, type LocalConfig } from '../../src/local/config.mts';
import { endpointKey } from '../../src/local/server.mts';
import type { Env } from './env.ts';

export function endpointsFor(config: LocalConfig, env: Env): Record<string, string> {
  const catalog = loadCatalog(env);
  const targets = TIERS.map((t) => config.tiers[t]);
  const endpoints: Record<string, string> = {};
  for (const target of targets) {
    const account = config.accounts[target.account];
    if (isPlanAccount(account)) continue;
    const found = chatCompletionsUrl(catalog, account.provider, target.model);
    if ('url' in found) endpoints[endpointKey(target)] = found.url;
  }
  return endpoints;
}
