import path from 'node:path';
import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import type { Env } from '../core/state.mts';

const ANSWER_LIMIT_MS = 30_000;

/**
 * Why phantom has to ask OpenCode instead of trusting its own settings: OpenCode 2.4.3 lays phantom's run config
 * (`OPENCODE_CONFIG_CONTENT`) over the user's own files, but those files are merged in too. Seen with 2.4.3:
 * - provider rules (`enabled_providers`, or an `allow` in `policies`) turn other providers back on, including one
 *   with no key yet, which `/connect` in OpenCode's screen can add a key to during the run;
 * - settings for the run's provider (a model's `settings.baseURL`, a second model) merge into it and send calls
 *   elsewhere. The run's provider has an id no user config uses (`phantom-relay-<4 letters>`), so this takes a file
 *   that names it on purpose, but it is checked anyway.
 * A call that goes around the relay skips phantom: unrouted, unlogged, on another account.
 *
 * The run's provider and models are read from the run's config in `env`. Returns the message to stop with, or null
 * when every folder is clean. Rejects with the spawn error when OpenCode can't be started (not installed).
 */
export async function openCodeRoutingProblem(env: Env, args: string[], cwd: string, limitMs = ANSWER_LIMIT_MS,
  approvedFolder?: string, signal?: AbortSignal): Promise<string | null> {
  const run = runProvider(env);
  const folders = foldersOpenCodeReads(args, cwd);
  const session = sessionNamed(args);
  if (session) {
    const found = await sessionFolder(session, env, cwd, limitMs, signal);
    if ('problem' in found) return found.problem;
    folders.push(found.folder);
  }
  if (approvedFolder && folders.some((folder) => realpathSync(folder) !== approvedFolder)) {
    return 'PHANTOM needs approval in the folder OpenCode opens. Start OpenCode from that folder or run command opencode to launch directly.';
  }
  for (const folder of new Set(folders)) {
    const problem = await folderProblem(run, env, folder, limitMs, signal);
    if (problem) return problem;
  }
  return null;
}

type RunProvider = { id: string; models: string[] };

function runProvider(env: Env): RunProvider {
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}') as { providers?: Record<string, { models?: Record<string, unknown> }> };
  const [id, provider] = Object.entries(config.providers ?? {})[0] ?? ['', {}];
  return { id, models: Object.keys(provider.models ?? {}).map((m) => `${id}/${m}`) };
}

/**
 * The folders OpenCode may read a project's opencode.json from: the one phantom runs in, and any folder named in
 * the arguments (`opencode <directory>` starts there). Checking an extra folder can only add a refusal.
 */
function foldersOpenCodeReads(args: string[], cwd: string): string[] {
  const named = args.filter((a) => !a.startsWith('-')).map((a) => path.resolve(cwd, a)).filter(isFolder);
  return [cwd, ...named];
}

function sessionNamed(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '-s' || args[i] === '--session') && args[i + 1]) return args[i + 1];
    if (args[i].startsWith('--session=')) return args[i].slice('--session='.length);
  }
  return null;
}

/**
 * The folder a saved session was started in. OpenCode runs a session named with -s with that folder's config, even
 * from another folder, so that folder is checked too. `opencode session export` says where it is.
 */
async function sessionFolder(id: string, env: Env, cwd: string, limitMs: number, signal?: AbortSignal): Promise<{ folder: string } | { problem: string }> {
  const exported = await askOpenCode(['session', 'export', '--standalone', id], env, cwd, limitMs, signal);
  let folder: unknown;
  try {
    folder = (JSON.parse(exported.stdout) as { info?: { location?: { directory?: unknown } } }).info?.location?.directory;
  } catch {
    folder = undefined;
  }
  if (exported.code === 0 && typeof folder === 'string' && folder) return { folder };
  const why = lastLine(exported.stderr) || 'it gave no folder';
  return {
    problem: `phantom opencode stopped before starting OpenCode: OpenCode continues session ${id} with the settings of the folder it was started in, and phantom couldn't find that folder to check it (OpenCode said: ${why}). Start phantom opencode in that session's folder and use -c, or start a new session.`,
  };
}

async function folderProblem(run: RunProvider, env: Env, folder: string, limitMs: number, signal?: AbortSignal): Promise<string | null> {
  const listed = await askOpenCode(['models', '--standalone'], env, folder, limitMs, signal);
  if (listed.code !== 0) {
    return `phantom opencode stopped before starting OpenCode: it first asks OpenCode which models it can use, and OpenCode answered with an error: ${lastLine(listed.stderr) || `exit code ${listed.code}`}. Fix that, then run phantom opencode again.`;
  }
  const outside = listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((model) => model && !run.models.includes(model));

  const answer = await askOpenCode(['debug', 'config', '--standalone'], env, folder, limitMs, signal);
  const others = otherConfigs(answer.stdout, run.id);
  if (!others) {
    return `phantom opencode stopped before starting OpenCode: it couldn't read OpenCode's list of config files (\`opencode debug config\`${answer.code === 0 ? '' : `: ${lastLine(answer.stderr) || `exit code ${answer.code}`}`}), so it can't tell whether one sends calls elsewhere. Fix that, then run phantom opencode again.`;
  }
  const touching = others.filter((c) => JSON.stringify(c.info ?? {}).includes(run.id));
  if (touching.length) {
    return `phantom opencode stopped before starting OpenCode: these OpenCode config files change phantom's provider for this run (${run.id}), which could send its calls somewhere else:\n${fileList(touching)}Remove those settings, then try again.`;
  }
  const opening = others.filter((c) => Array.isArray(c.info?.policies) && (c.info.policies as Rule[]).some((r) => opensAnotherProvider(r, run.id)));
  if (opening.length || outside.length) return stopMessage(outside, opening);
  return null;
}

type Source = { path?: unknown; info?: { policies?: unknown } & Record<string, unknown> };
type Rule = { action?: unknown; resource?: unknown; effect?: unknown };

/**
 * Every config source in `opencode debug config`'s answer except the run's own, which OpenCode shows with no file
 * and with the run's provider in it. Null when the answer can't be read.
 */
function otherConfigs(answer: string, runId: string): Source[] | null {
  let sources: unknown;
  try {
    sources = JSON.parse(answer);
  } catch {
    return null;
  }
  if (!Array.isArray(sources)) return null;
  const ours = (sources as Source[]).findLastIndex((s) => s?.path === undefined && Object.hasOwn((s?.info?.providers as object) ?? {}, runId));
  return (sources as Source[]).filter((s, i) => i !== ours && s?.info);
}

/**
 * Whether a rule lets OpenCode use a provider other than the run's. OpenCode shows a file's `enabled_providers` as
 * rules too (deny `*`, then allow each one named). An action with a `*` in it may cover provider.use, so it counts.
 * It counts whether or not that provider has a key now: `/connect` can add one during the run.
 */
function opensAnotherProvider(rule: Rule, runId: string): boolean {
  const coversProviders = rule?.action === 'provider.use' || (typeof rule?.action === 'string' && rule.action.includes('*'));
  return rule?.effect === 'allow' && coversProviders && rule.resource !== runId;
}

function stopMessage(outside: string[], files: Source[]): string {
  const shown = outside.length > 5 ? `${outside.slice(0, 5).join(', ')} and ${outside.length - 5} more` : outside.join(', ');
  const now = outside.length ? `OpenCode could already use models outside phantom (${shown}), and a call to one would skip phantom and go straight to that provider.` : '';
  if (!files.length) {
    return `phantom opencode stopped before starting OpenCode: ${now}\nphantom could not tell which config file turns them on; \`opencode debug config\` lists every file OpenCode reads. Remove the setting that adds them, then try again.`;
  }
  return `phantom opencode stopped before starting OpenCode: your OpenCode settings let it use providers other than phantom's. ${now || "OpenCode lists none of their models now, but /connect in OpenCode's screen could add a key during the run, and calls to that provider would skip phantom."}\nThese OpenCode config files turn other providers on, with their enabled_providers or policies setting:\n${fileList(files)}Remove that setting from them (or run phantom opencode where they don't apply), then try again.`;
}

function fileList(sources: Source[]): string {
  return sources.map((s) => `  ${typeof s.path === 'string' ? s.path : 'a config with no file'}\n`).join('');
}

/**
 * Runs `opencode <args>` in `folder` with `env`, and collects what it prints. OpenCode runs in a process group of
 * its own, so a helper it starts can be stopped with it: once OpenCode exits, its answer is complete, and a helper
 * still holding its output open is stopped. If OpenCode hasn't exited after `limitMs`, the whole group is stopped.
 * Ctrl+C reaches only phantom's own group, so on SIGINT or SIGTERM phantom stops OpenCode's group before it exits.
 */
function askOpenCode(args: string[], env: Env, folder: string, limitMs: number, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn('opencode', args, { cwd: folder, env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    let exitCode: number | null = null;
    const stopGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group has already ended.
      }
    };
    const onSignal = (signal: NodeJS.Signals) => {
      stopGroup();
      stopListening();
      process.kill(process.pid, signal);
    };
    const stopListening = () => {
      signal?.removeEventListener('abort', stopGroup);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    };
    if (signal) signal.addEventListener('abort', stopGroup, { once: true });
    else {
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
    }
    const finish = (answer: { code: number; stdout: string; stderr: string }) => {
      clearTimeout(timer);
      stopListening();
      if (signal?.aborted) reject(signal.reason);
      else resolve(answer);
    };
    const timer = setTimeout(() => {
      stopGroup();
      if (exitCode !== null) finish({ code: exitCode, stdout, stderr });
      else finish({ code: 1, stdout, stderr: `${stderr}\nOpenCode gave no answer within ${limitMs / 1000} seconds` });
    }, limitMs);
    child.stdout!.on('data', (chunk) => (stdout += chunk));
    child.stderr!.on('data', (chunk) => (stderr += chunk));
    child.on('error', (err) => {
      clearTimeout(timer);
      stopListening();
      reject(err);
    });
    child.on('exit', (code) => {
      exitCode = code ?? 1;
      stopGroup();
    });
    child.on('close', (code) => finish({ code: code ?? exitCode ?? 1, stdout, stderr }));
  });
}

function lastLine(text: string): string {
  const lines = text.replace(/\u001b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.at(-1) ?? '';
}

function isFolder(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
