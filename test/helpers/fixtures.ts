import type { LocalConfig } from '../../src/local/config.mts';

export const STARTER: LocalConfig = {
  log: true,
  sensitivity: 'balanced',
  improveAiModel: false,
  accounts: { gateway: { provider: 'vercel', signIn: { from: 'env', name: 'AI_GATEWAY_API_KEY' }, host: 'https://ai-gateway.vercel.sh' } },
  tiers: {
    standard: { account: 'gateway', model: 'deepseek/deepseek-v4.1-flash-1017' },
    frontier: { account: 'gateway', model: 'anthropic/claude-sonnet-5.5' },
  },
};

export const STARTER_FILE = { ...STARTER, accounts: { gateway: { kind: 'vercel', key: { from: 'env', name: 'AI_GATEWAY_API_KEY' }, host: 'https://ai-gateway.vercel.sh' } } };
