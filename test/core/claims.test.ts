import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAIMS } from '../../src/core/claims.mts';
import { improveAiModelSaved, improveAiModelText } from '../../src/local/improve-ai-model.mts';
import { cleanDirs, cli, tenv } from '../helpers/env.ts';

const REPO_FOLDER = fileURLToPath(new URL('../..', import.meta.url));
const CLAIMS_FILE = path.join(REPO_FOLDER, 'src/core/claims.mts');
const { defaultSetting, retentionDays } = CLAIMS.improveAiModel;

type Surface = { label: string; text: string };

const fileSurface = (relativePath: string): Surface => ({ label: relativePath, text: readFileSync(path.join(REPO_FOLDER, relativePath), 'utf8') });

const SOURCE_SURFACES: Surface[] = readdirSync(path.join(REPO_FOLDER, 'src'), { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.(mts|ts|tsx)$/.test(file) && path.join(REPO_FOLDER, 'src', file) !== CLAIMS_FILE)
  .map((file) => fileSurface(path.join('src', file)));
const DOCUMENT_SURFACES: Surface[] = [fileSurface('README.md'), fileSurface('AGENTS.md')];

const normalized = (text: string) => text.replace(/[‘’]/g, "'").replace(/\s+/g, ' ').toLowerCase();

const DAYS = /\b(\d+)[ -]days?\b/;
const ABOUT_KEEPING_DATA = /\b(?:keeps?|kept|stays?|stores?|stored|retains?|traces?|prompts?|repl(?:y|ies)|answers?|shares?|shared|improve ai model)\b/;

function retentionStatements(surface: Surface): { label: string; days: number; sentence: string }[] {
  return normalized(surface.text)
    .split(/[.!?;](?!\w)/)
    .filter((sentence) => DAYS.test(sentence) && ABOUT_KEEPING_DATA.test(sentence))
    .map((sentence) => ({ label: surface.label, days: Number(DAYS.exec(sentence)![1]), sentence }));
}

afterEach(cleanDirs);

describe('the claims phantom makes', () => {
  it('change only on purpose, with this snapshot updated in the same PR', () => {
    expect(CLAIMS).toMatchInlineSnapshot(`
      {
        "improveAiModel": {
          "defaultSetting": "off",
          "retentionDays": 90,
        },
      }
    `);
  });
});

describe('the code keeps each claim', () => {
  it('starts with Improve AI model at its claimed default', () => {
    expect(improveAiModelSaved(tenv()) ? 'on' : 'off').toBe(defaultSetting);
  });
});

describe('every surface says what the claims say', () => {
  it('does not imply that disabling improvement sharing also turns off hosted routing', () => {
    for (const surface of [...SOURCE_SURFACES, fileSurface('README.md')]) {
      expect(normalized(surface.text), surface.label).not.toMatch(/nothing is shared|shares nothing|stops all sharing/);
    }
  });

  it('takes how long PHANTOM keeps shared data from CLAIMS instead of typing it by hand in src/', () => {
    expect(SOURCE_SURFACES.flatMap(retentionStatements)).toEqual([]);
  });

  it('states the claimed retention wherever the README, AGENTS.md, the help or the Improve AI model text says how long PHANTOM keeps data', async () => {
    const env = tenv();
    const shown: Surface[] = [
      { label: 'phantom --help', text: (await cli(['--help'], env)).out },
      { label: 'phantom settings --help', text: (await cli(['settings', '--help'], env)).out },
      { label: 'Improve AI model on', text: improveAiModelText(true, '/traces') },
      { label: 'Improve AI model off', text: improveAiModelText(false, '/traces') },
    ];
    const statements = [...DOCUMENT_SURFACES, ...shown].flatMap(retentionStatements);
    for (const label of ['README.md', 'phantom --help', 'Improve AI model on', 'Improve AI model off']) {
      expect(statements.map((statement) => statement.label), label).toContain(label);
    }
    expect(statements.filter(({ days }) => days !== retentionDays)).toEqual([]);
  });
});
