// docs: The home screen, what `phantom` alone draws at a terminal: the ghost header (core/brand.mts) with this CLI's version and where the Phantom key comes from (the two-line header without the ghost when the window is too short for both), then the screen home.mts lays out, read again each time it comes back. Enter or a row's number starts an agent with the same command a person would type. s opens the settings workspace, r runs the report for the last day, ? prints the help, and k runs the command that fixes the first routing problem (saving a key, or signing in); each comes back to this screen, waiting for Back after the report, the help, or a fix that failed. With no tiers in local.json the one row is "Set up routing", which opens the setup wizard (workspace/setup.tsx), and with a local.json that does not read it is "Open settings", which opens the workspace. The agents are dimmed and Enter does not start one while none can start. q or Esc quits, Ctrl+C stops (130)
import { existsSync, statSync } from 'node:fs';
import type { Env } from '../core/state.mts';
import type { RunCommand } from '../core/helpers.mts';
import { brandHeader } from '../core/brand.mts';
import { colorOn, paint } from '../core/style.mts';
import { block, Cancelled, choose, keyboard, step, type PickIo } from '../core/pick.mts';
import { onPath } from '../agents/command.mts';
import { agentsLookedUp } from '../agents/found.mts';
import { readLastAgentRun } from '../agents/last-run.mts';
import { resolveApiKey } from '../agents/phantom-key.mts';
import { CliError } from '../core/errors.mts';
import { loadCatalog } from '../catalog/catalog.mts';
import { localConfigPath } from '../local/config.mts';
import { readRequests } from '../local/report.mts';
import { readSettings } from './accounts.mts';
import { homeEndColumn, homeHeaderStatus, homeLines, homeScreen, type HomeAction, type HomeScreen, type PhantomKeyFrom } from './home.mts';

type OpenSettings = (env: Env, runCommand: RunCommand) => Promise<{ type: 'exit' | 'agent'; code: number }>;

// Node refuses .tsx files (ERR_UNKNOWN_FILE_EXTENSION), so a static import would stop every command under Node; only Bun loads the workspace.
export const openWorkspace: OpenSettings = async (env, runCommand) => (await import('../workspace/workspace.tsx')).openWorkspace(env, runCommand);
export const openSetupWizard: OpenSettings = async (env, runCommand) => (await import('../workspace/setup.tsx')).openSetup(env, runCommand);

const GHOST_HEADER_LINES = 8;

const header = (write: (s: string) => void, env: Env, home: HomeScreen, columns: number, rows: number | undefined, bodyLines: number) => {
  const color = colorOn(env, true);
  const ghostFits = rows === undefined || GHOST_HEADER_LINES + bodyLines + 1 <= rows;
  write('\x1b[2J\x1b[H\n' + brandHeader(paint(env, color), color && ghostFits, homeHeaderStatus(home), homeEndColumn(columns)).join('\n') + '\n');
};

async function pickHomeAction(pick: PickIo, home: HomeScreen, startAt: number, columns: number): Promise<{ action: HomeAction; at: number } | null> {
  const p = paint(pick.env, colorOn(pick.env, true));
  const rows = home.rows;
  const draw = block(pick.write);
  let at = Math.min(Math.max(0, startAt), Math.max(0, rows.length - 1));
  const keys = (pick.keys ?? keyboard)();
  pick.write('\x1b[?25l');
  try {
    draw(homeLines(home, at, p, columns));
    for (;;) {
      const key = await keys.next();
      const row = rows.findIndex((r) => r.key === key);
      if (row !== -1 || (key === 'return' && rows.length)) {
        if (row !== -1) at = row;
        draw([`  ${p.lime('▸')} ${p.bold(rows[at].label)}`]);
        return { action: rows[at].action, at };
      }
      const keyed = home.keys.find((k) => k.key === key && k.action);
      if (keyed?.action) {
        draw([]);
        return { action: keyed.action, at };
      }
      if (key === 'escape' || key === 'q' || key === 'end') {
        draw([]);
        return null;
      }
      if (key === 'ctrl-c') {
        draw([]);
        throw new Cancelled();
      }
      if (!step(key) || rows.length === 0) continue;
      at = (at + rows.length + step(key)) % rows.length;
      draw(homeLines(home, at, p, columns));
    }
  } finally {
    pick.write('\n\x1b[?25h');
    keys.close();
  }
}

function phantomKeyFrom(env: Env): PhantomKeyFrom | null {
  try {
    return resolveApiKey(env)?.from ?? null;
  } catch (err) {
    if (err instanceof CliError) return null;
    throw err;
  }
}

const savedAt = (file: string) => (existsSync(file) ? statSync(file).mtime : null);

export async function runPicker(
  env: Env,
  pick: PickIo,
  write: (s: string) => void,
  runCommand: RunCommand,
  installed: (bin: string) => boolean = onPath,
  openSettings: OpenSettings = openWorkspace,
  openSetup: OpenSettings = openSetupWizard,
): Promise<number> {
  const opened = async (open: OpenSettings) => {
    const end = await open(env, runCommand);
    return end.type === 'exit' && end.code === 0 ? null : end.code;
  };
  const back = () => choose({ ...pick, esc: 'back' }, 'Done', [{ label: 'Back', value: true }]);
  const thenBack = async (argv: string[], always: boolean) => {
    write('\n');
    const code = await runCommand(argv);
    if (code === 130) return 130;
    if (always || code !== 0) {
      write('\n');
      await back();
    }
    return null;
  };
  try {
    let resumeAt = 0;
    for (;;) {
      const columns = pick.columns ?? 80;
      const home = homeScreen({
        settings: readSettings(env),
        catalog: loadCatalog(env),
        routingSavedAt: savedAt(localConfigPath(env)),
        agents: agentsLookedUp(installed),
        lastRun: readLastAgentRun(env),
        records: readRequests(env),
        phantomKeyFrom: phantomKeyFrom(env),
        now: new Date(),
      });
      header(write, env, home, columns, pick.rows, homeLines(home, resumeAt, paint(env, false), columns).length);
      const picked = await pickHomeAction(pick, home, resumeAt, columns);
      if (picked === null) return 0;
      resumeAt = picked.at;
      const action = picked.action;
      switch (action.kind) {
        case 'start':
          write('\n');
          return await runCommand([action.agent]);
        case 'settings':
        case 'set-up': {
          const code = await opened(action.kind === 'set-up' ? openSetup : openSettings);
          if (code !== null) return code;
          continue;
        }
        case 'report': {
          const code = await thenBack(['report', '--since', '1d', '--table'], true);
          if (code !== null) return code;
          continue;
        }
        case 'help': {
          const code = await thenBack(['--help'], true);
          if (code !== null) return code;
          continue;
        }
        case 'fix': {
          const code = await thenBack(action.argv, false);
          if (code !== null) return code;
          continue;
        }
        default: {
          const unhandled: never = action;
          return unhandled;
        }
      }
    }
  } catch (err) {
    if (err instanceof Cancelled) return 130;
    throw err;
  }
}
