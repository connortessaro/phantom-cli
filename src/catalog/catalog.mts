// docs: models.dev's v2 catalog of providers and models, the one opencode reads: the types every reader uses (`CatalogProvider`, `CatalogModel`, `Price`, `ApiName`), the parser that skips an entry it can't read and lets Phantom's own image tests (`IMAGE_TESTS`) beat the catalog, and the three copies phantom loads, newest first: memory, the saved copy in <state>/catalog/models-dev.json, and the snapshot built in at release time (snapshot.mts). `loadCatalog` never touches the network. `refreshCatalog` fetches when the saved copy is over a day old or missing, up to 10 seconds, and says why when it could not; `phantom settings models` waits for it and prints that, and the relay and the settings workspace start it with `refreshCatalogInBackground`, which drops it, and stop it when they end. PHANTOM_CATALOG_URL replaces the URL with another https:// address (anything else stops the command, since the catalog says where account keys go), and `off` turns the fetch off
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { die } from '../core/errors.mts';
import { stateDir, writePrivate, type Env } from '../core/state.mts';
import { SNAPSHOT } from './snapshot.mts';

export type ApiName = 'chat-completions' | 'responses' | 'messages';

export type Price = {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion: number | null;
  cacheWritePerMillion: number | null;
  varies: boolean;
};

export type CatalogModel = {
  id: string;
  name: string;
  readsImages: boolean;
  callsTools: boolean;
  contextTokens: number;
  price: Price | null;
  apis: Partial<Record<ApiName, { baseUrl: string | null }>>;
  recommendedApi: ApiName;
};

export type CatalogProvider = {
  id: string;
  name: string;
  keyEnv: string[];
  models: Record<string, CatalogModel>;
};

export type Catalog = Record<string, CatalogProvider>;

type SavedCatalog = { fetchedAt: number; etag: string | null; trimmed: unknown; catalog: Catalog };

/**
 * opencode asks for the same two hidden plans (`OPENAI_SUBSCRIPTIONS` in
 * packages/core/src/models-dev.ts, opencode commit f5a83bb1). Without
 * `include`, models.dev leaves out the ChatGPT plan and the Codex plan.
 */
export const CATALOG_URL = 'https://models.dev/experimental/v2.0/api.json?type=chat&include=openai-codex,openai-chatgpt';

export const MIN_PROVIDERS = 250;

const API_NAMES: readonly ApiName[] = ['chat-completions', 'responses', 'messages'];

const ONE_DAY = 24 * 60 * 60 * 1000;

const FETCH_TIMEOUT = 10_000;

class BadEntry extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function object(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new BadEntry();
  return value;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new BadEntry();
  return value;
}

function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new BadEntry();
  return value;
}

function yesNo(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new BadEntry();
  return value;
}

function texts(value: unknown): string[] {
  if (!Array.isArray(value)) throw new BadEntry();
  return value.map(text);
}

function at(value: unknown, ...keys: string[]): unknown {
  let current = value;
  for (const key of keys) {
    if (current === undefined || current === null) return undefined;
    current = object(current)[key];
  }
  return current ?? undefined;
}

function orElse<T, M>(value: unknown, read: (value: unknown) => T, missing: M): T | M {
  return value === undefined ? missing : read(value);
}

function skipBad<T>(read: () => T): T | null {
  try {
    return read();
  } catch (err) {
    if (err instanceof BadEntry) return null;
    throw err;
  }
}

/**
 * v2 lists exact MIME types (`image/png`), and some entries the bare kind
 * (`image`). opencode reads the kind before the slash (`modality` in
 * packages/core/src/models-dev.ts, opencode commit f5a83bb1).
 */
const isImage = (modality: string) => modality.split('/')[0] === 'image';

/**
 * A cache write price is a number, or an object keyed by cache time
 * (`{"5m": 2.5, "1h": 4}`). opencode takes the first value (`cacheWrite` in
 * packages/core/src/models-dev.ts, opencode commit f5a83bb1).
 */
function cacheWrite(value: unknown): number | null {
  return isObject(value) ? orElse(Object.values(value)[0], number, null) : number(value);
}

function parsePrice(cost: unknown): Price | null {
  const input = at(cost, 'text', 'input', 'price');
  const output = at(cost, 'text', 'output', 'price');
  if (input === undefined || output === undefined) return null;
  return {
    inputPerMillion: number(input),
    outputPerMillion: number(output),
    cacheReadPerMillion: orElse(at(cost, 'text', 'input', 'cache', 'read'), number, null),
    cacheWritePerMillion: orElse(at(cost, 'text', 'input', 'cache', 'write'), cacheWrite, null),
    varies: [at(cost, 'multipliers'), at(cost, 'text', 'input', 'overrides'), at(cost, 'text', 'output', 'overrides')].some((found) => found !== undefined),
  };
}

function parseApis(api: unknown): CatalogModel['apis'] {
  const apis: CatalogModel['apis'] = {};
  for (const name of API_NAMES) {
    const entry = at(api, name);
    if (entry === undefined) continue;
    const baseUrl = orElse(at(entry, 'base_url'), text, '');
    apis[name] = { baseUrl: baseUrl === '' ? null : baseUrl };
  }
  return apis;
}

function parseModel(raw: unknown): CatalogModel | null {
  const model = object(raw);
  if (model.type !== 'chat') return null;
  const apis = parseApis(model.api);
  const offered = API_NAMES.filter((name) => apis[name]);
  if (offered.length === 0) return null;
  return {
    id: text(model.id),
    name: text(model.name),
    readsImages: orElse(at(model, 'modalities', 'input'), texts, []).some(isImage),
    callsTools: orElse(at(model, 'capabilities', 'tools', 'supported'), yesNo, false),
    contextTokens: orElse(at(model, 'limit', 'context'), number, 0),
    price: parsePrice(model.cost),
    apis,
    recommendedApi: offered.find((name) => name === model.recommended_api) ?? offered[0],
  };
}

const IMAGE_TESTS: Record<string, Record<string, boolean>> = {
  // On 2026-11-30 Z.ai's Coding Plan endpoint answered "NO IMAGE" when glm-5.4 was sent a red test image, though models.dev lists image input for it.
  'zai-coding-plan': { 'glm-5.4': false },
};

function withImageTests(providerId: string, model: CatalogModel): CatalogModel {
  const tested = Object.hasOwn(IMAGE_TESTS, providerId) ? IMAGE_TESTS[providerId] : {};
  return Object.hasOwn(tested, model.id) ? { ...model, readsImages: tested[model.id] } : model;
}

function parseProvider(raw: unknown): CatalogProvider {
  const provider = object(raw);
  const id = text(provider.id);
  const models = Object.values(orElse(provider.models, object, {}))
    .flatMap((model) => skipBad(() => parseModel(model)) ?? [])
    .map((model) => withImageTests(id, model));
  return {
    id,
    name: text(provider.name),
    keyEnv: orElse(provider.env, texts, []),
    models: Object.fromEntries(models.map((model) => [model.id, model])),
  };
}

export function parseCatalog(raw: unknown): Catalog {
  const providers = isObject(raw) ? Object.values(raw).flatMap((provider) => skipBad(() => parseProvider(provider)) ?? []) : [];
  return Object.fromEntries(providers.map((provider) => [provider.id, provider]));
}

type Fields = { [key: string]: true | Fields };

const FIELDS_READ: Fields = {
  id: true,
  name: true,
  type: true,
  modalities: { input: true },
  capabilities: { tools: { supported: true } },
  limit: { context: true },
  api: Object.fromEntries(API_NAMES.map((name) => [name, { base_url: true }])),
  recommended_api: true,
  cost: { text: { input: { price: true, cache: { read: true, write: true }, overrides: true }, output: { price: true, overrides: true } }, multipliers: true },
};

function keepFields(value: unknown, fields: Fields): unknown {
  if (!isObject(value)) return value;
  const kept = Object.entries(fields).flatMap(([key, inner]) => (Object.hasOwn(value, key) ? [[key, inner === true ? value[key] : keepFields(value[key], inner)]] : []));
  return Object.fromEntries(kept);
}

export function trimCatalog(raw: unknown): Record<string, unknown> {
  if (!isObject(raw)) return {};
  const providers = Object.values(raw).flatMap((provider) => {
    if (skipBad(() => parseProvider(provider)) === null) return [];
    const { id, name, env, models } = provider as Record<string, unknown>;
    const kept = Object.entries(isObject(models) ? models : {}).filter(([, model]) => skipBad(() => parseModel(model)) !== null);
    return [[id as string, { id, name, env, models: Object.fromEntries(kept.map(([key, model]) => [key, keepFields(model, FIELDS_READ)])) }]];
  });
  return Object.fromEntries(providers);
}

export function findModel(catalog: Catalog, provider: string, model: string): CatalogModel | null {
  const models = Object.hasOwn(catalog, provider) ? catalog[provider].models : {};
  return Object.hasOwn(models, model) ? models[model] : null;
}

export function catalogFile(env: Env): string {
  return path.join(stateDir(env), 'catalog', 'models-dev.json');
}

function readSaved(file: string): SavedCatalog | null {
  try {
    const saved = object(JSON.parse(readFileSync(file, 'utf8')));
    return { fetchedAt: number(saved.fetchedAt), etag: orElse(saved.etag ?? undefined, text, null), trimmed: object(saved.catalog), catalog: parseCatalog(saved.catalog) };
  } catch {
    return null;
  }
}

function writeSaved(env: Env, file: string, fetchedAt: number, etag: string | null, trimmed: unknown): void {
  writePrivate(env, file, JSON.stringify({ fetchedAt, etag, catalog: trimmed }));
}

let bundled: Catalog | null = null;

function bundledCatalog(): Catalog {
  bundled ??= parseCatalog(JSON.parse(gunzipSync(Buffer.from(SNAPSHOT, 'base64')).toString('utf8')));
  return bundled;
}

const inMemory = new Map<string, Catalog>();

export function loadCatalog(env: Env): Catalog {
  const file = catalogFile(env);
  const kept = inMemory.get(file);
  if (kept) return kept;
  const catalog = readSaved(file)?.catalog ?? bundledCatalog();
  inMemory.set(file, catalog);
  return catalog;
}

function catalogUrl(env: Env): string | null {
  const url = env.PHANTOM_CATALOG_URL || CATALOG_URL;
  if (url === 'off') return null;
  if (!URL.canParse(url) || new URL(url).protocol !== 'https:') {
    die(`PHANTOM_CATALOG_URL must be an https:// address, or off, not ${url}. The catalog says where phantom sends your account keys, so phantom won't fetch it any other way.`, 'catalog_url_invalid');
  }
  return url;
}

const isStale = (saved: SavedCatalog | null) => saved === null || Math.abs(Date.now() - saved.fetchedAt) > ONE_DAY;

export type CatalogRefresh = { done: 'off' | 'fresh' | 'fetched' } | { failed: string };

export async function refreshCatalog(env: Env, stop?: AbortSignal): Promise<CatalogRefresh> {
  const url = catalogUrl(env);
  if (url === null) return { done: 'off' };
  const file = catalogFile(env);
  const saved = readSaved(file);
  if (!isStale(saved)) return { done: 'fresh' };
  try {
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT);
    const answer = await fetch(url, {
      headers: saved?.etag ? { 'if-none-match': saved.etag } : {},
      signal: stop ? AbortSignal.any([stop, timeout]) : timeout,
    });
    if (answer.status === 304 && saved) {
      writeSaved(env, file, Date.now(), saved.etag, saved.trimmed);
      return { done: 'fetched' };
    }
    if (!answer.ok) return { failed: `${new URL(url).host} answered ${answer.status}` };
    const trimmed = trimCatalog(await answer.json());
    const catalog = parseCatalog(trimmed);
    const count = Object.keys(catalog).length;
    if (count < MIN_PROVIDERS) return { failed: `${new URL(url).host} listed ${count} providers, too few to be the whole catalog` };
    writeSaved(env, file, Date.now(), answer.headers.get('etag'), trimmed);
    inMemory.set(file, catalog);
    return { done: 'fetched' };
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') return { failed: `no answer from ${new URL(url).host} within ${FETCH_TIMEOUT / 1000} seconds` };
    if (err instanceof TypeError && err.message === 'fetch failed') return { failed: `could not reach ${new URL(url).host}` };
    return { failed: err instanceof Error ? err.message : String(err) };
  }
}

export function refreshCatalogInBackground(env: Env): () => void {
  catalogUrl(env);
  const stop = new AbortController();
  void refreshCatalog(env, stop.signal);
  return () => stop.abort();
}
