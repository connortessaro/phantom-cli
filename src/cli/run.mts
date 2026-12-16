// docs: `run()`, the CLI's one entry: reads the command line, opens the agent picker for `phantom` alone and the settings workspace for `phantom settings` alone at a terminal (`config` is its older second name, left out of the help), loading Ink only then, prints help, refuses an unknown command or a flag missing from a non-agent command's usage, and hands everything else to the command's handler in commands.mts. A run typed in the shell (not one the picker or the workspace runs for a choice) also sends its command's name while Improve AI model is on (telemetry.mts), and waits for that send before it returns
import { VERSION } from '../core/version.mts';
import { nodeTrustWarning } from '../core/node-trust.mts';
import { die } from '../core/errors.mts';
import { moveOldStateFolder } from '../core/state.mts';
import { colorOn, fitText, paint } from '../core/style.mts';
import { handleError, parseFlags, pickIo, type CommandInput, type RunCommand } from '../core/helpers.mts';
import { closestCommand, startScreen } from './start.mts';
import { openWorkspace, runPicker } from './app.mts';
import { COMMANDS, findCommand } from './commands.mts';
import { helpText } from './help.mts';
import { sendCliRun } from './telemetry.mts';

const EVERY_COMMAND_FLAGS = ['table', 'json', 'help'];

function flagsOf(command: (typeof COMMANDS)[number]): Set<string> {
  return new Set([...[...command.help.matchAll(/--([a-z][a-z0-9-]*)/g)].map((m) => m[1]), ...EVERY_COMMAND_FLAGS]);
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
    return run(next, env, { ...io, fromMenu: true, ...kept, input: options.input }, node);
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
      return await runPicker(env, pick, io.stderr, runCommand);
    } catch (err) {
      return handleError(err, io.stderr, { human: io.isTTY, env });
    } finally {
      await counted;
    }
  }
  if (own.includes('--help') || own.includes('-h')) {
    const usage = findCommand(own[0])?.help;
    io.stdout((usage ?? helpText(paint(env, colorOn(env, io.stdoutIsTTY)))) + '\n');
    return 0;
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
    counted = countRun(command.name);
    if (command.name === 'settings' && own.length === 1 && pick) return (await openWorkspace(env, runCommand)).code;

    const subcommand = argv[1] && !argv[1].startsWith('--') ? argv[1] : undefined;
    const flags = parseFlags(own.slice(subcommand ? 2 : 1));
    if (command.handler !== COMMANDS[0].handler) {
      const known = flagsOf(command);
      for (const name of Object.keys(flags)) {
        if (known.has(name)) continue;
        const guess = closestCommand(name, [...known]);
        die(`Unknown flag --${name} for phantom ${command.name}.${guess ? ` Did you mean --${guess}?` : ''} See phantom ${command.name} --help.`, 'unknown_flag');
      }
    }
    const table = Boolean(flags['table']) || (Boolean(io.stdoutIsTTY) && !flags['json']);
    return await command.handler({ argv, env, io, subcommand, flags, table, baseUrl: env.PHANTOM_BASE_URL });
  } catch (err) {
    return handleError(err, io.stderr, { human: io.isTTY, env });
  } finally {
    await counted;
  }
}
