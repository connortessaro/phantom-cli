import type { Agent } from '../agents/command.mts';
import { folderConnections } from '../bridge/connection.mts';
import { startMenu } from '../bridge/menu.mts';
import { VERSION } from '../core/version.mts';
import { nodeTrustWarning } from '../core/node-trust.mts';
import { die } from '../core/errors.mts';
import { moveOldStateFolder } from '../core/state.mts';
import { colorOn, fitText, paint } from '../core/style.mts';
import { handleError, parseFlags, pickIo, type CommandInput, type RunCommand } from '../core/helpers.mts';
import { closestCommand, startScreen } from './start.mts';
import { openWorkspace } from './app.mts';
import { COMMANDS, findCommand, type CommandDefinition } from './commands.mts';
import { helpText } from './help.mts';
import { sendCliRun } from './telemetry.mts';

const EVERY_COMMAND_FLAGS = ['table', 'json', 'help'];

function refuseUnknownFlags(command: CommandDefinition, names: readonly string[], restOwn: string[], flags: CommandInput['flags']): void {
  const shortFlag = restOwn.find((arg) => arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1);
  if (shortFlag) {
    die(`Unknown flag ${shortFlag} for phantom ${command.name}. See phantom ${command.name} --help.`, 'unknown_flag');
  }
  const known = [...names, ...EVERY_COMMAND_FLAGS];
  for (const name of Object.keys(flags)) {
    if (known.includes(name)) continue;
    const guess = closestCommand(name, known);
    die(`Unknown flag --${name} for phantom ${command.name}.${guess ? ` Did you mean --${guess}?` : ''} See phantom ${command.name} --help.`, 'unknown_flag');
  }
}

export async function run(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
  io: CommandInput['io'] = {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    isTTY: Boolean(process.stderr.isTTY),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    columns: process.stdout.columns || process.stderr.columns,
  },
  node: string = process.versions.node,
): Promise<number> {
  if (io.columns) {
    const { columns, stdout, stderr } = io;
    io = {
      ...io,
      ...(io.stdoutIsTTY ? { stdout: (s: string) => stdout(fitText(s, columns)) } : {}),
      ...(io.isTTY ? { stderr: (s: string) => stderr(fitText(s, columns)) } : {}),
    };
  }
  const unsafe = nodeTrustWarning(node);
  if (unsafe) io.stderr(unsafe);
  const notice = moveOldStateFolder(env);
  if (notice) io.stderr(notice + '\n');
  if (argv[0] === '--version' || argv[0] === '-v') {
    io.stdout(VERSION + '\n');
    return 0;
  }
  if (argv[0] === 'help') argv = [...argv.slice(1, 2), '--help'];

  const own = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
  const runCommand: RunCommand = (next, options = {}) => {
    const kept = options.output ? { stdout: options.output, stderr: options.output, columns: undefined } : {};
    return run(next, env, { ...io, fromMenu: true, ...kept, input: options.input, signal: options.signal }, node);
  };
  const countRun = (command: string) => (io.fromMenu ? Promise.resolve() : sendCliRun(env, command));
  const pick = pickIo({ io, env });
  if (argv.length === 0) {
    if (!pick) {
      io.stdout(startScreen(env, colorOn(env, io.stdoutIsTTY)) + '\n');
      return 0;
    }
    const counted = countRun('picker');
    try {
      startMenu(env, io.stderr);
      return (await openWorkspace(env, runCommand)).code;
    } catch (err) {
      return handleError(err, io.stderr, { human: io.isTTY, env });
    } finally {
      await counted;
    }
  }
  if (own.includes('--help') || own.includes('-h')) {
    const first = own[0];
    const target = first && !first.startsWith('-') ? findCommand(first) : undefined;
    if (!first || first.startsWith('-') || target) {
      const usage = target?.help;
      io.stdout((usage ?? helpText(paint(env, colorOn(env, io.stdoutIsTTY)))) + '\n');
      return 0;
    }
  }

  let counted: Promise<void> = Promise.resolve();
  try {
    const command = findCommand(argv[0]);
    if (!command) {
      const guess = closestCommand(argv[0], COMMANDS.map((entry) => entry.name));
      die(
        guess
          ? `Unknown command "${argv[0]}". Did you mean phantom ${guess}?`
          : `Unknown command "${argv[0]}". phantom starts your coding agents: phantom (pick one), phantom settings for accounts and models, phantom report for activity, phantom --help for the rest.`,
        'unknown_command',
      );
    }
    if (!command.skipTelemetry && !(command.name === 'status' && own.some((arg) => arg === '--local' || arg.startsWith('--local=')))) counted = countRun(command.name);
    if (command.name === 'settings' && own.length === 1 && pick) return (await openWorkspace(env, runCommand, 'settings')).code;

    if (command.flags.kind === 'passed-to-agent' && pick && argv.length === 1) {
      const agent = command.name as Agent;
      if (!folderConnections(env).approvedHere.includes(agent)) return (await openWorkspace(env, runCommand, 'agent', agent)).code;
    }
    const subcommand = argv[1] && !argv[1].startsWith('-') ? argv[1] : undefined;
    const restOwn = own.slice(subcommand ? 2 : 1);
    const flags = parseFlags(restOwn);
    if (command.flags.kind === 'checked') refuseUnknownFlags(command, command.flags.names, restOwn, flags);
    const table = Boolean(flags['table']) || (Boolean(io.stdoutIsTTY) && !flags['json']);
    return await command.handler({ argv, env, io, subcommand, flags, table, baseUrl: env.PHANTOM_BASE_URL });
  } catch (err) {
    return handleError(err, io.stderr, { human: io.isTTY, env });
  } finally {
    await counted;
  }
}
