import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from '../../src/phantom.mts';
import { HELP } from '../../src/cli/help.mts';
import { COMMANDS } from '../../src/cli/commands.mts';
import { VERSION } from '../../src/core/version.mts';
import { cli, tenv, cleanDirs, tmp } from '../helpers/env.ts';
import { unstyled } from '../../src/core/style.mts';

describe('cli/run', () => {
  beforeEach(() => cleanDirs());
  afterEach(() => {
    vi.restoreAllMocks();
    cleanDirs();
  });

  it('phantom alone without a terminal prints the way in; the wordmark shows only in a terminal', async () => {
    const rNoArgs = await cli([], tenv());
    expect(rNoArgs.code).toBe(0);
    expect(rNoArgs.err).toBe('');
    expect(unstyled((await cli([], tenv(), { stdoutIsTTY: true })).out)).toContain('██████');
    expect(rNoArgs.out).not.toContain('██████');
    expect(rNoArgs.out.trim().split('\n')).toHaveLength(3);

    for (const argv of [['-h'], ['--help'], ['help']]) {
      const r = await cli(argv, tenv());
      expect(r.code).toBe(0);
      expect(r.out).toBe(HELP + '\n');
    }
    expect((await cli(['help', 'settings'], tenv())).out).toBe(COMMANDS.find((c) => c.name === 'settings')!.help + '\n');
    expect((await cli(['-v'], tenv())).out).toBe(VERSION + '\n');
    expect((await cli(['--version'], tenv())).out).toBe(VERSION + '\n');
  });

  it('an unknown command names itself, or the command it was probably meant to be', async () => {
    const r = await cli(['frobnicate'], tenv({ PHANTOM_API_KEY: 'sk-a' }));
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('unknown_command');
    expect(r.error().message).toContain('"frobnicate"');
    expect((await cli(['settngs'], tenv())).error().message).toContain('phantom settings?');
    expect((await cli(['REPROT'], tenv())).error().message).toContain('phantom report?');
  });

  it('refuses a flag the command does not take, and suggests the near one; agents keep their own flags', async () => {
    const r = await cli(['report', '--sincee', '1d'], tenv());
    expect(r.error()).toMatchObject({ code: 'unknown_flag' });
    expect(r.error().message).toContain('--since?');
    expect((await cli(['settings', 'show', '--bogus'], tenv())).error().code).toBe('unknown_flag');
    expect((await cli(['replay', '--improve-ai-model', 'on'], tenv())).error().code).toBe('unknown_flag');
  });

  it('each command declares its flags and its help shows every one; the agents pass theirs on', () => {
    for (const command of COMMANDS) {
      if (command.flags.kind === 'passed-to-agent') {
        expect(['pi', 'opencode', 'codex', 'claude']).toContain(command.name);
        continue;
      }
      for (const name of command.flags.names) expect(command.help, `phantom ${command.name} --${name}`).toMatch(new RegExp(`--${name}(?![a-z0-9-])`));
    }
    expect(COMMANDS.filter((command) => command.flags.kind === 'passed-to-agent').map((command) => command.name)).toEqual(['pi', 'opencode', 'codex', 'claude']);
  });

  it('main() runs the CLI from process.argv and exits with its code on failure', async () => {
    vi.stubEnv('PHANTOM_STATE_DIR', tmp());
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const origArgv = process.argv;
    const originalExitCode = process.exitCode;
    try {
      process.argv = ['node', 'phantom', '--version'];
      await main();
      expect(outSpy).toHaveBeenCalledWith(VERSION + '\n');
      expect(exit).not.toHaveBeenCalled();

      process.argv = ['node', 'phantom', 'bogus'];
      await main();
      expect(exit).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown command'));
    } finally {
      process.argv = origArgv;
      process.exitCode = originalExitCode;
    }
  });

  it('phantom --help lists phantom settings and leaves out its older name, phantom config', async () => {
    const help = (await cli(['--help'], tenv())).out;
    expect(help).toContain('phantom settings');
    expect(help).not.toContain('phantom config');
  });

  it('phantom config still runs everything phantom settings does, as a second name', async () => {
    const env = tenv();
    expect((await cli(['settings', '--standard', 'zai:glm-5.4', '--frontier', 'zai:glm-5.4'], env)).code).toBe(0);
    const settings = await cli(['settings', 'show', '--json'], env);
    const config = await cli(['config', 'show', '--json'], env);
    expect(config.code).toBe(0);
    expect(config.out).toBe(settings.out);
    expect((await cli(['config', '--help'], env)).out).toBe(COMMANDS.find((c) => c.name === 'settings')!.help + '\n');
    expect((await cli(['config', 'show', '--bogus'], env)).error().message).toContain('See phantom settings --help.');
  });

  it('ignores flags after -- when checking for --help', async () => {
    const r = await cli(['settings', 'bogus', '--', '--help'], tenv());
    expect(r.out).not.toBe(HELP + '\n');
    expect(r.code).toBe(1);
    expect(r.error().code).toBe('config_usage');
  });

  it('refuses an unknown command even when --help is passed, and refuses short flags on non-agent commands', async () => {
    const unknownHelp = await cli(['bogus', '--help'], tenv());
    expect(unknownHelp.code).toBe(1);
    expect(unknownHelp.error().code).toBe('unknown_command');

    const shortFlag = await cli(['status', '-x'], tenv());
    expect(shortFlag.code).toBe(1);
    expect(shortFlag.error().code).toBe('unknown_flag');
  });
});
