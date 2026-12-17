import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { writeLocalConfig } from '../../src/local/config.mts';
import { STARTER } from '../helpers/fixtures.ts';
import { cleanDirs, tmp } from '../helpers/env.ts';

const PHANTOM_CLI = path.join(import.meta.dirname, '../../src/phantom.mts');
const AGENT_BYTES_PER_STREAM = 1024 * 1024;
const AGENT_EXIT_CODE = 7;
const STDOUT_MARKER_BYTE = 0;
const STDERR_MARKER_BYTE = 1;

const FAKE_AGENT = `#!/bin/sh
touch "$AGENT_STARTED_FILE"
head -c ${AGENT_BYTES_PER_STREAM} /dev/zero
head -c ${AGENT_BYTES_PER_STREAM} /dev/zero | tr '\\000' '\\001' >&2
exit ${AGENT_EXIT_CODE}
`;

const SLOW_READER_PIPELINE = `{ bun "$PHANTOM_CLI" claude; echo $? > "$PHANTOM_EXIT_CODE_FILE"; } 2>&1 | (
  while [ ! -e "$AGENT_STARTED_FILE" ] && [ ! -e "$PHANTOM_EXIT_CODE_FILE" ]; do sleep 0.05; done
  sleep 0.5
  cat > "$RECEIVED_FILE"
)`;

const countOf = (bytes: Buffer, marker: number) => bytes.reduce((count, byte) => count + (byte === marker ? 1 : 0), 0);

afterEach(cleanDirs);

describe('phantom <agent> with its output piped to a slow reader', () => {
  it('passes every byte the agent writes to stdout and stderr through `2>&1 | slow reader`, and keeps its exit code', () => {
    const home = tmp('phantom-pipe-home-');
    const fakeAgentFolder = path.join(home, 'bin');
    mkdirSync(fakeAgentFolder);
    writeFileSync(path.join(fakeAgentFolder, 'claude'), FAKE_AGENT);
    chmodSync(path.join(fakeAgentFolder, 'claude'), 0o755);
    const receivedFile = path.join(home, 'received');
    const phantomExitCodeFile = path.join(home, 'phantom-exit-code');
    const stateFolder = path.join(home, 'state');
    writeLocalConfig({ PHANTOM_STATE_DIR: stateFolder, PHANTOM_KEYCHAIN: '0' }, STARTER);

    const pipeline = spawnSync('/bin/sh', ['-c', SLOW_READER_PIPELINE], {
      env: {
        PATH: `${fakeAgentFolder}:${process.env.PATH}`,
        HOME: home,
        PHANTOM_STATE_DIR: stateFolder,
        PHANTOM_KEYCHAIN: '0',
        PHANTOM_CATALOG_URL: 'off',
        AI_GATEWAY_API_KEY: 'planted-gateway-key-placeholder',
        PHANTOM_BASE_URL: 'https://127.0.0.1:9',
        PHANTOM_CLI,
        AGENT_STARTED_FILE: path.join(home, 'agent-started'),
        RECEIVED_FILE: receivedFile,
        PHANTOM_EXIT_CODE_FILE: phantomExitCodeFile,
      },
      timeout: 30_000,
    });

    expect(pipeline.status, pipeline.stderr.toString()).toBe(0);
    expect(readFileSync(phantomExitCodeFile, 'utf8').trim()).toBe(String(AGENT_EXIT_CODE));
    const received = readFileSync(receivedFile);
    expect(countOf(received, STDOUT_MARKER_BYTE)).toBe(AGENT_BYTES_PER_STREAM);
    expect(countOf(received, STDERR_MARKER_BYTE)).toBe(AGENT_BYTES_PER_STREAM);
  }, 40_000);
});
