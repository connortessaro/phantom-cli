// docs: The settings workspace that `phantom settings` opens at a terminal (and the agent picker's Settings): a full-screen Ink app on stderr in the alternate screen, so stdout stays free and the shell's scrollback comes back on exit, with the whole window painted in Phantom's dark ground (colors.tsx). It reads the files with data.mts, feeds each key to step.mts, and carries out the effect: a command through the same `RunCommand` a script's words go through (its output kept for a box on screen, headed by the outcome it printed with the command dim under it, or the terminal handed back for `chatgpt login` and `login`), then a fresh read; the Routing tab's models; or leaving, with the agent started after the screen closes. At the top, the tab bar; at the bottom, a rule and the keys for the focus (step.mts `hintText`). Below 60 columns or 16 rows it asks for a bigger window. Also the pieces the setup wizard (setup.tsx) shares: `openFullScreen`, `captureCommand`, `keyPress` (Ctrl+S included), the window and the result box. models.dev's catalog refreshes in the background while it is open
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { render, useApp, useInput, usePaste, useStdout, type Key } from 'ink';
import { refreshCatalogInBackground } from '../catalog/catalog.mts';
import type { RunCommand } from '../core/helpers.mts';
import type { Env } from '../core/state.mts';
import { colorOn } from '../core/style.mts';
import { onPath, type Agent } from '../agents/command.mts';
import { loadModelOptions, readWorkspace } from './data.mts';
import { AccountsTab } from './accounts.tsx';
import { AgentsTab } from './agents.tsx';
import { HomeTab } from './home.tsx';
import { Box, ColorsOn, Text } from './colors.tsx';
import { KeyLine, Notice, TabBar } from './parts.tsx';
import { RoutingTab } from './routing.tsx';
import { UsageTab } from './usage.tsx';
import { commandDone, commandLine, effectFailed, hintText, resized, resultText, startState, step, tooSmall, withData, withModels, type CommandResult, type Effect, type KeyPress, type Size, type WorkspaceState } from './step.mts';

export function ResultBox({ result }: { result: CommandResult }) {
  const { headline, details } = resultText(result);
  return (
    <Notice title={`${result.code === 0 ? '✓' : '✗'} ${headline}`} color={result.code === 0 ? 'good' : 'bad'}>
      <Text color="muted">{commandLine(result.argv)}</Text>
      {details.length ? <Text>{details.join('\n')}</Text> : null}
    </Notice>
  );
}

export function Window({ env, size, children }: { env: Env; size: Size; children: ReactNode }) {
  return (
    <ColorsOn.Provider value={colorOn(env, true)}>
      <Box flexDirection="column" width={size.columns} height={size.rows} backgroundColor="background">
        {children}
      </Box>
    </ColorsOn.Provider>
  );
}

export const tooSmallText = (purpose: string) => `Make the window at least 60 columns by 16 rows ${purpose} (esc leaves).`;

export async function captureCommand(runCommand: RunCommand, argv: string[], input?: string): Promise<CommandResult> {
  let output = '';
  let code: number;
  try {
    code = await runCommand(argv, { output: (text) => void (output += text), ...(input !== undefined && { input }) });
  } catch (err) {
    code = 1;
    output += (err as Error).message;
  }
  return { argv, code, output };
}

export type WorkspaceEnd = { type: 'exit'; code: number } | { type: 'agent'; agent: Agent };

export function keyPress(input: string, key: Key): KeyPress | null {
  if (key.ctrl && input === 'c') return { key: 'ctrl-c' };
  if (key.ctrl && input === 's') return { key: 'ctrl-s' };
  if (key.upArrow) return { key: 'up' };
  if (key.downArrow) return { key: 'down' };
  if (key.leftArrow) return { key: 'left' };
  if (key.rightArrow) return { key: 'right' };
  if (key.return) return { key: 'enter' };
  if (key.escape) return { key: 'escape' };
  if (key.backspace || key.delete) return { key: 'backspace' };
  if (key.tab) return { key: key.shift ? 'shift-tab' : 'tab' };
  if (key.ctrl || key.meta || !input) return null;
  return { text: input };
}

type WorkspaceProps = { env: Env; runCommand: RunCommand; installed?: (bin: string) => boolean; onEnd: (end: WorkspaceEnd) => void };

export function sizeOf(stdout: NodeJS.WritableStream): Size {
  const tty = stdout as Partial<NodeJS.WriteStream>;
  return { columns: tty.columns || 80, rows: tty.rows || 24 };
}

export function Workspace({ env, runCommand, installed = onPath, onEnd }: WorkspaceProps) {
  const { exit, suspendTerminal } = useApp();
  const { stdout } = useStdout();
  const read = () => readWorkspace(env, installed);
  const [state, setState] = useState<WorkspaceState>(() => startState(read(), sizeOf(stdout)));
  const latest = useRef(state);
  const update = (change: (s: WorkspaceState) => WorkspaceState) => {
    latest.current = change(latest.current);
    setState(latest.current);
  };

  useEffect(() => refreshCatalogInBackground(env), [env]);

  useEffect(() => {
    const onResize = () => update((s) => resized(s, sizeOf(stdout)));
    stdout.on('resize', onResize);
    return () => void stdout.off('resize', onResize);
  }, [stdout]);

  const finish = (result: CommandResult) => update((s) => commandDone(s, read(), result));

  const captured = async (argv: string[], input?: string) => finish(await captureCommand(runCommand, argv, input));

  const perform = async (effect: Effect): Promise<void> => {
    switch (effect.type) {
      case 'none':
        return;
      case 'run':
        return captured(effect.argv);
      case 'run-with-input':
        return captured(effect.argv, effect.input);
      case 'hand-back': {
        let code = 1;
        await suspendTerminal(async () => {
          code = await runCommand(effect.argv);
        });
        return finish({ argv: effect.argv, code, output: '' });
      }
      case 'load-models': {
        const models = await loadModelOptions(env, latest.current.data.providers);
        return update((s) => withModels(s, models));
      }
      case 'reload':
        return update((s) => withData(s, read()));
      case 'start-agent':
        onEnd({ type: 'agent', agent: effect.agent });
        return exit();
      case 'exit':
        onEnd({ type: 'exit', code: effect.code });
        return exit();
      default: {
        const unhandled: never = effect;
        return unhandled;
      }
    }
  };

  const feed = (press: KeyPress) => {
    const next = step(latest.current, press);
    update(() => next.state);
    perform(next.effect).catch((err: unknown) => update((s) => effectFailed(s, err)));
  };

  useInput((input, key) => {
    const press = keyPress(input, key);
    if (press) feed(press);
  });

  usePaste((text) => feed({ text }));

  const width = state.size.columns;
  if (tooSmall(state.size)) {
    return (
      <Window env={env} size={state.size}>
        <Text>{tooSmallText('to use phantom settings')}</Text>
      </Window>
    );
  }
  const focusedRow = state.focus.at === 'row' ? state.focus.value : null;
  return (
    <Window env={env} size={state.size}>
      <Box flexShrink={0}>
        <TabBar tab={state.tab} focused={state.focus.at === 'tabs'} width={width} />
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} overflowY="hidden" paddingTop={state.size.rows >= 20 ? 1 : 0}>
        {state.data.problem && state.tab !== 'agents' && state.tab !== 'usage' ? (
          <Notice title="local.json does not read" color="warn">
            <Text>{state.data.problem}</Text>
            <Text color="muted">Fix or delete it, then press r.</Text>
          </Notice>
        ) : state.tab === 'home' && !state.data.configured ? (
          <Notice title="No routing set up yet">
            <Text>Choose accounts and models in Accounts and Routing. Nothing is saved until you save.</Text>
          </Notice>
        ) : state.tab === 'home' ? (
          <HomeTab figures={state.data.figures} hours={state.data.hours} size={state.size} />
        ) : state.tab === 'accounts' ? (
          <AccountsTab state={state} width={width} />
        ) : state.tab === 'routing' ? (
          <RoutingTab state={state} width={width} />
        ) : state.tab === 'agents' ? (
          <AgentsTab agents={state.data.agents} problem={state.data.problem} focused={focusedRow} width={width} />
        ) : (
          <UsageTab state={state} />
        )}
      </Box>
      {state.result ? <ResultBox result={state.result} /> : null}
      <KeyLine hints={hintText(state)} width={width} />
    </Window>
  );
}

export async function openFullScreen(draw: (onEnd: (end: WorkspaceEnd) => void) => ReactElement, runCommand: RunCommand): Promise<WorkspaceEnd & { code: number }> {
  let end: WorkspaceEnd = { type: 'exit', code: 0 };
  const app = render(draw((e) => (end = e)), {
    stdout: process.stderr,
    alternateScreen: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  try {
    await app.waitUntilExit();
  } finally {
    app.unmount();
  }
  const ended = end as WorkspaceEnd;
  if (ended.type === 'exit') return ended;
  return { ...ended, code: await runCommand([ended.agent]) };
}

export const openWorkspace = (env: Env, runCommand: RunCommand) => openFullScreen((onEnd) => <Workspace env={env} runCommand={runCommand} onEnd={onEnd} />, runCommand);
