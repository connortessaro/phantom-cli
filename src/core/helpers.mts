// docs: What every command shares: its input (`CommandInput`), flag parsing, `out` (a table or JSON), `handleError` (one line or a JSON error on stderr, and the exit code), `pickIo` (the arrow-key picker, only when `canPick` allows it) and `openUrl`
import { spawn } from 'node:child_process';
import { PhantomApiError, CliError } from './errors.mts';
import type { Env } from './state.mts';
import { colorOn, paint, paintCommands } from './style.mts';
import { explainNetworkError } from './request.mts';
import { Cancelled, canPick, type KeySource, type PickIo } from './pick.mts';

export function pickIo(input: Pick<CommandInput, 'io' | 'env'>): PickIo | null {
  const { io, env } = input;
  if (!(io.keys ? io.isTTY : canPick(env, io.isTTY))) return null;
  return { write: io.stderr, env, keys: io.keys, esc: io.fromMenu ? 'back' : 'cancel', columns: process.stderr.columns, rows: process.stderr.rows };
}

export function handleError(
  err: unknown,
  stderr: (s: string) => void = (s) => process.stderr.write(s),
  opts: { human?: boolean; env?: Env } = {},
): number {
  if (err instanceof Cancelled) return 130;
  const api = err instanceof PhantomApiError ? err : null;
  const offline = explainNetworkError(err);
  const code = api ? api.code : err instanceof CliError ? err.code : offline ? 'network_error' : 'unknown';
  const message = offline ?? (err instanceof Error ? err.message : String(err));
  if (opts.human) {
    const p = paint(opts.env ?? {}, colorOn(opts.env ?? {}, true));
    const lit = paintCommands(p, message);
    const detail = api ? `HTTP ${api.status}, ${code}` : '';
    stderr(`\n  ${p.red('✗')} ${lit}\n${detail ? p.dim(`    ${detail}`) + '\n' : ''}\n`);
  } else {
    stderr(JSON.stringify({ error: { ...(api ? { status: api.status } : {}), code, message } }) + '\n');
  }
  if (api) return api.status === 401 || api.status === 403 ? 2 : 1;
  return err instanceof CliError ? err.exitCode : 1;
}

export function parseFlags(args: string[]): Record<string, string | true> {
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        flags[arg.slice(2)] = args[++i];
      } else {
        flags[arg.slice(2)] = true;
      }
    }
  }
  return flags;
}

export function openUrl(url: string): void {
  try {
    if (new URL(url).protocol !== 'https:') return;
    const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', new URL(url).href]] : ['xdg-open', [url]];
    spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  } catch {
  }
}

export function out(
  data: unknown,
  table: boolean,
  render: (d: unknown) => string,
  stdout: (s: string) => void = (s) => process.stdout.write(s),
) {
  if (table) {
    stdout(render(data) + '\n');
  } else {
    stdout(JSON.stringify(data, null, 2) + '\n');
  }
}

export type RunCommand = (argv: string[], options?: { input?: string; output?: (text: string) => void }) => Promise<number>;

export type CommandInput = {
  argv: string[];
  env: Env;
  io: {
    stdout: (s: string) => void;
    stderr: (s: string) => void;
    isTTY?: boolean;
    stdoutIsTTY?: boolean;
    columns?: number;
    ask?: (question: string) => Promise<string>;
    keys?: () => KeySource;
    fromMenu?: boolean;
    input?: string;
  };
  subcommand: string | undefined;
  flags: Record<string, string | true>;
  table: boolean;
  baseUrl: string | undefined;
};
