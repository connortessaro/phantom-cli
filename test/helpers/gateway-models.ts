/**
 * The Gateway's GET /v1/models answer, cut short: the fields
 * https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions#list-models
 * shows (id, object, created, owned_by), plus `name` and `type`, which the live
 * answer also carries (seen 2026-11-28). An embedding model is not a chat model.
 */
export const GATEWAY_LIST = {
  object: 'list',
  data: [
    { id: 'deepseek/deepseek-v4.1-flash-1017', object: 'model', created: 1, owned_by: 'deepseek', name: 'DeepSeek V4.1 Flash', type: 'language' },
    { id: 'deepseek/deepseek-v4.1-flash-1017-fast', object: 'model', created: 1, owned_by: 'deepseek', name: 'DeepSeek V4.1 Flash Fast', type: 'language' },
    { id: 'anthropic/claude-sonnet-5.5', object: 'model', created: 1, owned_by: 'anthropic', name: 'Claude Sonnet 5.5', type: 'language' },
    { id: 'anthropic/claude-sonnet-5.5-batch', object: 'model', created: 1, owned_by: 'anthropic', name: 'Claude Sonnet 5.5 Batch', type: 'language' },
    { id: 'openai/text-embedding-9', object: 'model', created: 1, owned_by: 'openai', name: 'Embedding', type: 'embedding' },
  ],
};
