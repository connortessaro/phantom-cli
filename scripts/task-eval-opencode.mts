import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AGENTS } from '../src/agents/command.mts';
import { editObserver } from '../src/agents/opencode-edits.mts';
import { task } from './task-eval-fixture.mts';

const exec = promisify(execFile);
const title = 'PHANTOM task evaluation';

function agentEnv(root: string) {
  return {
    PATH: process.env.PATH,
    HOME: root,
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_STATE_HOME: path.join(root, 'state'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    DO_NOT_TRACK: '1',
    PHANTOM_CATALOG_URL: 'off',
    PHANTOM_KEYCHAIN: '0',
    PHANTOM_STATE_DIR: path.join(root, 'phantom'),
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  };
}

export async function openCodeVersion(binary: string) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'phantom-eval-version-'));
  try {
    const { stdout } = await exec(binary, ['--version'], { cwd: root, env: agentEnv(root), timeout: 5000 });
    return /\bv?(\d+\.\d+\.\d+(?:[-\w.]*)?)/.exec(stdout)?.[1] ?? null;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runOpenCode(binary: string, root: string, folder: string, url: string, token: string, observeEdits: boolean, timeoutMs: number, signal?: AbortSignal) {
  const childEnv = agentEnv(root);
  const launch = AGENTS.opencode.launch(url, ['run', '--agent', 'build', '--format', 'json', '--title', title, task.prompt], childEnv, root, token);
  const agentConfig = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!);
  if (observeEdits) agentConfig.plugins.push(editObserver(root, agentConfig.model.split('/')[0]));
  agentConfig.agents = { build: { permissions: [
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'read', resource: task.filename, effect: 'allow' },
    { action: 'edit', resource: task.filename, effect: 'allow' },
  ] } };
  launch.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(agentConfig);
  try {
    await exec(binary, launch.args, { cwd: folder, env: launch.env, signal, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
    return 'completed';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Install OpenCode or pass its executable with --opencode.');
    return signal?.aborted || (error as { killed?: boolean }).killed ? 'timeout' : 'error';
  }
}
