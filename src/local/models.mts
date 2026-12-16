// docs: The models each account offers: Phantom AI's chat models from Phantom's GET /v1/models (each kept with whether it is ZDR or free), the Gateway's list endpoint, the ChatGPT plan's list on the sign-in token, and for every other provider its models in models.dev's catalog (catalog/catalog.mts), with those that don't speak Chat Completions kept hidden. `listModels` picks the one for an account in local.json and reads its key or sign-in, sending a Gateway key only to the address the account's key is pinned to; `phantom settings models`, the tier flags and the model dropdowns of the settings workspace's Routing tab and the setup wizard's Tiers step use it. `readsImages` answers from the catalog first, then from the Gateway's `vision` tag for a Gateway model the catalog lacks
import { findModel, loadCatalog } from '../catalog/catalog.mts';
import { OPENAI, currentSession } from '../chatgpt/session.mts';
import { answerError, apiBase, fetchAnswer } from '../core/request.mts';
import type { Env } from '../core/state.mts';
import { GATEWAY, GATEWAY_HOST, PHANTOM_AI, providerLabel } from './accounts.mts';
import { sessionProblem } from './chatgpt-plan.mts';
import { isPlanAccount, type Account, type LocalConfig, type Target } from './config.mts';
import type { ImageReaders, ReadsImages } from './decide.mts';
import { resolveKey } from './keys.mts';

export type ModelEntry = { id: string; name?: string; hidden?: true; images?: boolean; zdr?: true; free?: true };

const LIST_TIMEOUT = 15_000;

async function phantomModels(env: Env): Promise<ModelEntry[]> {
  const { res, answer } = await fetchAnswer(`${apiBase(env.PHANTOM_BASE_URL)}/models`, {}, 'GET /models', LIST_TIMEOUT);
  if (!res.ok) throw answerError(res.status, answer);
  const data = (answer.json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new Error('Phantom AI returned a model list in an unexpected format.');
  return data.flatMap((model: { id?: unknown; name?: unknown; kind?: unknown; capabilities?: unknown; zdr?: unknown; free?: unknown }) =>
    typeof model?.id === 'string' && model.kind === 'chat'
      ? [{
          id: model.id,
          ...(typeof model.name === 'string' && { name: model.name }),
          ...(Array.isArray(model.capabilities) && { images: model.capabilities.includes('vision') }),
          ...(model.zdr === true && { zdr: true as const }),
          ...(model.free === true && { free: true as const }),
        }]
      : [],
  );
}

async function getJson(url: string, headers: Record<string, string>, who: string): Promise<unknown> {
  const answer = await fetch(url, { headers, signal: AbortSignal.timeout(LIST_TIMEOUT) });
  const body: unknown = await answer.json().catch(() => null);
  if (!answer.ok) {
    const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
    throw new Error(`${who} answered ${answer.status}${typeof code === 'string' ? ` ${code}` : ''}`);
  }
  return body;
}

/**
 * The Gateway's models: GET <host>/v1/models
 * (https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions#list-models),
 * `data[].id` in the Gateway's order. The page shows id, object, created and
 * owned_by; the live answer also carries `name` and `type` (seen 2026-11-28),
 * so a model whose `type` says it isn't a chat model is kept hidden. The list
 * answers without a key, so the key goes along only when there is one.
 */
export async function gatewayModels(host: string, key?: string): Promise<ModelEntry[]> {
  const body = await getJson(`${host}/v1/models`, key ? { authorization: `Bearer ${key}` } : {}, 'the Gateway');
  const data = (body as { data?: unknown }).data;
  return (Array.isArray(data) ? data : []).flatMap((m: { id?: unknown; name?: unknown; type?: unknown; tags?: unknown }) =>
    typeof m?.id === 'string'
      ? [
          {
            id: m.id,
            ...(typeof m.name === 'string' && { name: m.name }),
            ...(m.type !== undefined && m.type !== 'language' && { hidden: true as const }),
            ...(Array.isArray(m.tags) && { images: m.tags.includes('vision') }),
          },
        ]
      : [],
  );
}

/**
 * The ChatGPT plan's models for the signed-in account: GET
 * https://api.openai.com/v1/models on the plan token, `models[]` with `slug`,
 * `display_name` and `visibility`, in the server's order. Only `visibility:
 * "list"` is meant for display
 * (https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference),
 * so the rest are kept hidden.
 */
export async function chatgptPlanModels(token: string): Promise<ModelEntry[]> {
  const body = await getJson(`${OPENAI.resource}/models`, { authorization: `Bearer ${token}` }, 'OpenAI');
  const models = (body as { models?: unknown }).models;
  return (Array.isArray(models) ? models : []).flatMap((m: { slug?: unknown; display_name?: unknown; visibility?: unknown }) =>
    typeof m?.slug === 'string' ? [{ id: m.slug, ...(typeof m.display_name === 'string' && { name: m.display_name }), ...(m.visibility !== 'list' && { hidden: true as const }) }] : [],
  );
}

function catalogModels(env: Env, provider: string): ModelEntry[] {
  const listed = loadCatalog(env)[provider]?.models ?? {};
  return Object.values(listed).map((m) => ({ id: m.id, name: m.name, images: m.readsImages, ...(!m.apis['chat-completions'] && { hidden: true as const }) }));
}

export type ModelList =
  | { account: string; kind: string; source: 'live' | 'catalog'; models: ModelEntry[] }
  | { account: string; kind: string; error: string };

export async function listModels(name: string, account: Account, env: Env): Promise<ModelList> {
  const head = { account: name, kind: account.provider };
  try {
    if (account.provider === PHANTOM_AI.provider) {
      return { ...head, source: 'live', models: await phantomModels(env) };
    }
    if (isPlanAccount(account)) {
      const session = await currentSession(env);
      if (session.kind !== 'signed-in') return { ...head, error: sessionProblem(session) };
      return { ...head, source: 'live', models: await chatgptPlanModels(session.account.access_token) };
    }
    if (account.provider === GATEWAY) {
      if (account.host === null) return { ...head, source: 'live', models: await gatewayModels(GATEWAY_HOST) };
      const lookup = resolveKey(env, name, account);
      return { ...head, source: 'live', models: await gatewayModels(account.host, lookup.found ? lookup.key : undefined) };
    }
    return { ...head, source: 'catalog', models: catalogModels(env, account.provider) };
  } catch (err) {
    const label = providerLabel(loadCatalog(env), account.provider);
    const error = err instanceof Error && err.name === 'TimeoutError' ? `no answer from the ${label} within ${LIST_TIMEOUT / 1000} seconds` : err instanceof TypeError ? `could not reach the ${label}` : (err as Error).message;
    return { ...head, error };
  }
}

export async function readsImages(name: string, account: Account, model: string, env: Env): Promise<ReadsImages> {
  const listed = findModel(loadCatalog(env), account.provider, model);
  if (listed) return listed.readsImages;
  if (account.provider !== GATEWAY) return 'unknown';
  const list = await listModels(name, account, env);
  if ('error' in list) return 'unknown';
  return list.models.find((m) => m.id === model)?.images ?? 'unknown';
}

export function imageReaderFor(accounts: LocalConfig['accounts'], env: Env): (target: Target) => Promise<ReadsImages> {
  const known = new Map<string, boolean>();
  return async (target) => {
    const key = `${target.account}\n${target.model}`;
    const saved = known.get(key);
    if (saved !== undefined) return saved;
    const account = accounts[target.account];
    const answer = account ? await readsImages(target.account, account, target.model, env) : 'unknown';
    if (answer !== 'unknown') known.set(key, answer);
    return answer;
  };
}

export function imageReadersFor(config: Pick<LocalConfig, 'tiers' | 'accounts'>, env: Env, read = imageReaderFor(config.accounts, env)): () => Promise<ImageReaders> {
  return async () => {
    const [standard, frontier] = await Promise.all([read(config.tiers.standard), read(config.tiers.frontier)]);
    return { standard, frontier };
  };
}
