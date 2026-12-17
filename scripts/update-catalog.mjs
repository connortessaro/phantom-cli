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
const base64 = gzipSync(JSON.stringify(trimmed), { level: 9 }).toString('base64');
const source = [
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
