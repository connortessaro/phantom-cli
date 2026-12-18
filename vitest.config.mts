import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: { PHANTOM_KEYCHAIN: '0', FORCE_COLOR: '0', HOME: mkdtempSync(path.join(tmpdir(), 'phantom-test-home-')) },
    coverage: {
      include: ['src/**/*.mts', 'src/**/*.tsx'],
      thresholds: { statements: 95, branches: 90, functions: 95, lines: 95 },
    },
  },
});
