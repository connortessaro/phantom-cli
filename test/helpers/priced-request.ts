import { ProviderReader, profile } from '../../src/local/provider-evidence.mts';
import { requestRecord } from './request-record.ts';

export function pricedRequest(model: string, input: number, output: number) {
  const reader = new ProviderReader(false, () => 20);
  reader.observe({ model, service_tier: 'default', usage: { prompt_tokens: input, completion_tokens: output } });
  const execution = profile({ agent: 'opencode', agentVersion: '2.5.1', model, provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions', body: {} }, reader, 'ok', 30);
  return requestRecord({ model, execution, tokens: reader.usage });
}
