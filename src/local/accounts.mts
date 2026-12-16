// docs: What phantom on this computer knows about connecting a provider from models.dev's catalog (catalog/catalog.mts). `howToConnect` says whether a provider signs in with a key (and the environment variable a new account reads first), with the ChatGPT sign-in, with `phantom login`, or not yet and why; `chatCompletionsUrl` finds where the relay sends a target's Chat Completions, with a Bearer key, or the problem that stops `phantom pi`; `providerHost` is the address a new account keeps for its key (`hostOf` a URL), and `providerHosts` every address models.dev gives for a provider. Also the ChatGPT plan's entry, the `kind` names CLI 1.8.0 wrote (`OLD_KINDS`), the five names a person types for a provider instead of its id (`BUILT_IN_NAMES`; `providerNamed` reads a name as one of those, a phantom-<n> model name, or a catalog id), the three names a person types for Phantom AI's routers (phantom, phantom:free and phantom:zdr stand for phantom, phantom:free and phantom:private, the ids local.json and the server use; the ids and names a CLI before the rename wrote (`LEGACY_PHANTOM_ROUTER_IDS`) still read as those; `phantomRouterId` reads an id or a legacy id, `phantomRouterIdIn` reads a saved model id, bare or after `phantom:`, `phantomRouterName` gives a router id's name, `phantomRouterNamed` a name's or id's id, `phantomRouterIds` the three ids, `phantomModelAfterAccount` reads what follows `phantom:` in a tier flag, and `splitTarget` splits `account:model`), what to say at startup (`NOTICES`), and `accountLabel`, the name screens show for an account: its provider's name, with the account's own name added when two accounts share a provider
import { findModel, type ApiName, type Catalog } from '../catalog/catalog.mts';
import { OPENAI } from '../chatgpt/session.mts';
import { shown } from './keys.mts';

/** The ChatGPT plan: https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference */
export const CHATGPT_PLAN = { provider: 'openai-chatgpt', label: 'ChatGPT plan', responsesUrl: OPENAI.responses };

export const GATEWAY = 'vercel';

export const GATEWAY_HOST = 'https://ai-gateway.vercel.sh';

export const PHANTOM_AI = { provider: 'phantom', label: 'Phantom AI' };

export const OLD_KINDS: Record<string, string> = { gateway: GATEWAY, 'zai-coding-plan': 'zai-coding-plan', 'chatgpt-plan': CHATGPT_PLAN.provider };

export const BUILT_IN_NAMES: Record<string, string> = { gateway: GATEWAY, zai: 'zai-coding-plan', 'zai-api': 'zai', chatgpt: CHATGPT_PLAN.provider, phantom: PHANTOM_AI.provider };

export const NOTICES: Record<string, string> = {
  /** Z.ai's GLM Coding Plan: https://docs.z.ai/devpack/tool/others */
  'zai-coding-plan': 'Z.ai limits the coding plan to supported tools, and this is not one. Your account, your risk.',
};

const PLAN_LATER = ['openai-codex', 'github-copilot', 'gitlab'];

export const isEnvName = (name: string) => /^[A-Z_][A-Z0-9_]{0,63}$/.test(name);

type NotYet = 'plan-later' | 'no-chat-completions' | 'placeholder' | 'not-in-catalog';

export type HowToConnect = { by: 'key'; defaultEnv: string | null } | { by: 'chatgpt-sign-in' } | { by: 'phantom-sign-in' } | { by: 'nothing-yet'; why: NotYet };

export type ConnectProblem = {
  code: 'local_provider_unknown' | 'local_provider_plan' | 'local_provider_api' | 'local_provider_address' | 'local_model_api';
  why: string;
};

function chatBaseUrls(catalog: Catalog, provider: string): string[] {
  const models = Object.hasOwn(catalog, provider) ? Object.values(catalog[provider].models) : [];
  return models.flatMap((model) => model.apis['chat-completions']?.baseUrl ?? []);
}

export function providerNamed(catalog: Catalog, name: string): string | null {
  if (/^phantom-[1-9]\d*$/.test(name)) return PHANTOM_AI.provider;
  if (Object.hasOwn(BUILT_IN_NAMES, name)) return BUILT_IN_NAMES[name];
  return Object.hasOwn(catalog, name) ? name : null;
}

export function howToConnect(catalog: Catalog, provider: string): HowToConnect {
  if (provider === CHATGPT_PLAN.provider) return { by: 'chatgpt-sign-in' };
  if (provider === PHANTOM_AI.provider) return { by: 'phantom-sign-in' };
  if (PLAN_LATER.includes(provider)) return { by: 'nothing-yet', why: 'plan-later' };
  if (!Object.hasOwn(catalog, provider)) return { by: 'nothing-yet', why: 'not-in-catalog' };
  const baseUrls = chatBaseUrls(catalog, provider);
  if (!baseUrls.length) return { by: 'nothing-yet', why: 'no-chat-completions' };
  if (baseUrls.some((url) => url.includes('${'))) return { by: 'nothing-yet', why: 'placeholder' };
  const first = catalog[provider].keyEnv[0];
  return { by: 'key', defaultEnv: first && isEnvName(first) ? first : null };
}

export function providerLabel(catalog: Catalog, provider: string): string {
  if (provider === CHATGPT_PLAN.provider) return CHATGPT_PLAN.label;
  if (provider === PHANTOM_AI.provider) return PHANTOM_AI.label;
  return Object.hasOwn(catalog, provider) ? catalog[provider].name : shown(provider);
}

export function accountLabel(catalog: Catalog, accounts: Record<string, { provider: string }>, name: string): string {
  if (!Object.hasOwn(accounts, name)) return shown(name);
  const provider = accounts[name].provider;
  const label = providerLabel(catalog, provider);
  return Object.values(accounts).filter((account) => account.provider === provider).length > 1 ? `${label} (${shown(name)})` : label;
}

const placeholderIn = (url: string) => url.match(/\$\{[^}]*\}/)?.[0] ?? '${...}';

const apiList = (apis: ApiName[]) => (apis.length ? apis.join(', ') : 'no API phantom knows');

export function notYetProblem(catalog: Catalog, provider: string, why: NotYet): ConnectProblem {
  const label = providerLabel(catalog, provider);
  switch (why) {
    case 'plan-later':
      return { code: 'local_provider_plan', why: `${label} signs in with a plan, which phantom can't do yet` };
    case 'not-in-catalog':
      return { code: 'local_provider_unknown', why: `models.dev's catalog has no provider "${label}"` };
    case 'no-chat-completions': {
      const apis = new Set(Object.values(catalog[provider].models).flatMap((model) => Object.keys(model.apis) as ApiName[]));
      return { code: 'local_provider_api', why: `No ${label} model speaks Chat Completions, which phantom sends. They speak ${apiList([...apis])}` };
    }
    case 'placeholder': {
      const url = chatBaseUrls(catalog, provider).find((base) => base.includes('${')) ?? '';
      return { code: 'local_provider_address', why: `${label}'s base URL holds ${placeholderIn(url)}, which phantom can't fill in yet` };
    }
    default: {
      const unhandled: never = why;
      return unhandled;
    }
  }
}

function mostListed(urls: string[]): string {
  const counts = new Map<string, number>();
  for (const url of urls) counts.set(url, (counts.get(url) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

function sendsKeySafely(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === 'https:' || (protocol === 'http:' && (hostname === '127.0.0.1' || hostname === 'localhost'));
}

export const isKeyHost = (host: string) => sendsKeySafely(host) && new URL(host).origin === host;

export const hostOf = (url: string) => new URL(url).origin;

export function providerHost(catalog: Catalog, provider: string): string | null {
  const urls = chatBaseUrls(catalog, provider).filter(sendsKeySafely);
  return urls.length ? hostOf(mostListed(urls)) : null;
}

export function providerHosts(catalog: Catalog, provider: string): string[] {
  return [...new Set(chatBaseUrls(catalog, provider).filter(sendsKeySafely).map(hostOf))];
}

export function chatCompletionsUrl(catalog: Catalog, provider: string, model: string): { url: string } | ConnectProblem {
  const how = howToConnect(catalog, provider);
  const label = providerLabel(catalog, provider);
  switch (how.by) {
    case 'key':
      break;
    case 'chatgpt-sign-in':
      return { code: 'local_provider_plan', why: `${label} takes the ChatGPT sign-in, not Chat Completions with a key` };
    case 'phantom-sign-in':
      return { code: 'local_provider_plan', why: `${label} takes the sign-in from phantom login, not Chat Completions with a key` };
    case 'nothing-yet':
      return notYetProblem(catalog, provider, how.why);
    default: {
      const unhandled: never = how;
      return unhandled;
    }
  }
  const listed = findModel(catalog, provider, model);
  if (listed && !listed.apis['chat-completions']) {
    return { code: 'local_model_api', why: `${shown(model)} on ${label} speaks ${apiList(Object.keys(listed.apis) as ApiName[])}, not Chat Completions, which phantom sends` };
  }
  const baseUrl = listed?.apis['chat-completions']?.baseUrl ?? mostListed(chatBaseUrls(catalog, provider));
  if (baseUrl.includes('${')) return { code: 'local_provider_address', why: `${label}'s base URL holds ${placeholderIn(baseUrl)}, which phantom can't fill in yet` };
  if (!sendsKeySafely(baseUrl)) return { code: 'local_provider_address', why: `${label}'s base URL ${baseUrl} is neither https nor on this computer, so phantom won't send it a key` };
  return { url: `${baseUrl}/chat/completions` };
}

const PHANTOM_MODEL = /^(?:(?:phantom|phantom-1)(?::(?:free|private))?|[a-z0-9-]+\/\S+)$/i;

const PHANTOM_ROUTERS = [
  { name: 'phantom', id: 'phantom' },
  { name: 'phantom:free', id: 'phantom:free' },
  { name: 'phantom:zdr', id: 'phantom:private' },
] as const;

const LEGACY_PHANTOM_ROUTER_IDS: Readonly<Record<string, string>> = {
  'phantom-1': 'phantom',
  'phantom-1:free': 'phantom:free',
  'phantom-1:private': 'phantom:private',
};

export const phantomRouterId = (nameOrId: string): string | undefined =>
  PHANTOM_ROUTERS.find((router) => router.id === nameOrId)?.id ?? LEGACY_PHANTOM_ROUTER_IDS[nameOrId.toLowerCase()];

export const phantomRouterNamed = (nameOrId: string): string | undefined =>
  PHANTOM_ROUTERS.find((router) => router.name === nameOrId)?.id ?? phantomRouterId(nameOrId);

export const phantomRouterIdIn = (saved: string): string | undefined => {
  const bare = saved.startsWith('phantom:') ? saved.slice('phantom:'.length) : saved;
  return phantomRouterNamed(saved) ?? phantomRouterId(bare);
};

export const phantomRouterName = (modelId: string): string => {
  const id = phantomRouterNamed(modelId);
  return PHANTOM_ROUTERS.find((router) => router.id === id)?.name ?? modelId;
};

export const phantomRouterIds: readonly string[] = PHANTOM_ROUTERS.map((router) => router.id);

export const phantomModelAfterAccount = (typed: string): string =>
  PHANTOM_ROUTERS.find((router) => router.name === (typed ? `phantom:${typed}` : 'phantom'))?.id ?? phantomRouterId(typed) ?? typed;

export function splitTarget(value: string): { name: string; model: string } | null {
  const colon = value.indexOf(':');
  if (colon === -1) return { name: value, model: '' };
  if (colon === 0 || colon === value.length - 1) return null;
  return { name: value.slice(0, colon), model: value.slice(colon + 1) };
}

export function modelProblem(provider: string, model: string): string | null {
  if (shown(model) !== model) return 'that looks like a key, not a model id';
  if (provider === PHANTOM_AI.provider && !PHANTOM_MODEL.test(model)) return 'use phantom, phantom:free, phantom:zdr or a vendor/model id for Phantom AI';
  return null;
}
