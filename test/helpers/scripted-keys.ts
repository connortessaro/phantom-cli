import type { KeySource } from '../../src/core/pick.mts';

export function scriptedKeys(names: string[]): () => KeySource {
  const left = [...names];
  const source: KeySource = { next: async () => left.shift() ?? 'end', close: () => {} };
  return () => source;
}
