// docs: Writes src/catalog/snapshot.mts, the catalog built into the CLI: fetches models.dev's v2 catalog (CATALOG_URL in src/catalog/catalog.mts) with a plain GET, keeps only the providers, models and fields phantom reads (`trimCatalog`), and saves it gzipped, in base64. Prints how many providers fall in each `howToConnect` group (src/local/accounts.mts): a key, the ChatGPT sign-in, a plan phantom can't sign in to yet, no Chat Completions, or a placeholder in the base URL. Refuses a catalog that parses to fewer than MIN_PROVIDERS providers. Each CLI release runs `node scripts/update-catalog.mjs` in cli/ before the version bump
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { CATALOG_URL, MIN_PROVIDERS, parseCatalog, trimCatalog } from '../src/catalog/catalog.mts';
import { howToConnect } from '../src/local/accounts.mts';

const snapshotFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/catalog/snapshot.mts');

const answer = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(60_000) });
if (!answer.ok) {
  console.error(`models.dev answered ${answer.status}; the snapshot is unchanged.`);
  process.exit(1);
}
const trimmed = trimCatalog(await answer.json());
const catalog = parseCatalog(trimmed);
const providers = Object.keys(catalog).length;
const models = Object.values(catalog).reduce((sum, provider) => sum + Object.keys(provider.models).length, 0);
if (providers < MIN_PROVIDERS) {
  console.error(`models.dev's catalog parsed to ${providers} providers, fewer than ${MIN_PROVIDERS}; the snapshot is unchanged.`);
  process.exit(1);
}
const day = new Date().toISOString().slice(0, 10);
const base64 = gzipSync(JSON.stringify(trimmed), { level: 9 }).toString('base64');
const source = [
  `// docs: models.dev's catalog as fetched on ${day}, ${providers} providers and ${models} models, trimmed to what phantom reads, gzipped and in base64. scripts/update-catalog.mjs writes this file; never edit it by hand`,
  `export const SNAPSHOT = '${base64}';`,
  '',
].join('\n');
writeFileSync(snapshotFile, source);
console.log(`Wrote ${path.relative(process.cwd(), snapshotFile)}: ${providers} providers, ${models} models, ${source.length} bytes.`);

const groups = {};
for (const provider of Object.keys(catalog)) {
  const how = howToConnect(catalog, provider);
  const group = how.by === 'nothing-yet' ? how.why : how.by;
  groups[group] = (groups[group] ?? 0) + 1;
}
console.log(`How each provider connects: ${Object.entries(groups).map(([group, count]) => `${group} ${count}`).join(', ')}.`);
