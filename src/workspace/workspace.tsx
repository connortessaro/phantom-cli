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
import { Box, ColorsOn, Text } from './colors.tsx';
import { KeyLine, Notice, TabBar } from './parts.tsx';
import { RoutingTab } from './routing.tsx';
import { UsageTab } from './usage.tsx';
import {
  commandDone,
  commandLine,
  effectFailed,
  hintText,
  oauthCancelled,
  oauthStarted,
  resized,
  resultText,
  startState,
  step,
  tooSmall,
  withData,
  withModels,
  type CommandResult,
  type Effect,
  type KeyPress,
  type Size,
  type Tab,
  type WorkspaceState,
} from './step.mts';

export function ResultBox({ result }: { result: CommandResult }) {
  const { headline, details } = resultText(result);
  return (
    <Notice title={`${result.code === 0 ? '✓' : '✗'} ${headline.replace(/^[✓✗]\s*/, '')}`} color={result.code === 0 ? 'good' : 'bad'}>
      <Text color="muted">{commandLine(result.argv)}</Text>
      {details.length ? <Text>{details.join('\n')}</Text> : null}
    </Notice>
  );
}

const SHORTCUTS: readonly (readonly [keys: string, what: string])[] = [
  ['tab  shift+tab', 'Next and previous tab: Agent, Providers, Settings, Report. ← → switch tabs too, except where they choose an option.'],
  ['← →', 'Choose the Report range, a button, or a model filter (All, Free, ZDR) when one is highlighted.'],
  ['↑ ↓', 'Move up and down within a tab, a list or a picker.'],
  ['↵  space', 'Open a picker, start an agent, press a button, or change the highlighted setting. ↵ or space cycles Sensitivity.'],
  ['1-4', 'Start that coding agent from the Agent tab.'],
  ['/  a', 'Filter providers. Add a provider.'],
  ['c  k  x', 'On Providers: connect with a key or sign in, use a Keychain item, remove a saved key (it asks first).'],
  ['m  f', 'Choose models for a provider. Browse Phantom AI free models.'],
  ['ctrl+k', 'While typing a key: switch between pasting a key and naming a Keychain item.'],
  ['esc  r  q', 'Esc closes this help, or goes back to Agent. With help closed, r reloads and q quits.'],
];

const SHORTCUT_KEY_COLUMN = 16;

function HelpOverlay() {
  return (
    <Notice title="KEYBOARD SHORTCUTS" color="accent">
      <Box flexDirection="column" marginTop={1}>
        {SHORTCUTS.map(([keys, what]) => (
          <Box key={keys}>
            <Box width={SHORTCUT_KEY_COLUMN} flexShrink={0}>
              <Text bold color="accent">{keys}</Text>
            </Box>
            <Box flexGrow={1} flexShrink={1}>
              <Text color="muted">{what}</Text>
            </Box>
          </Box>
        ))}
      </Box>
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

export async function captureCommand(
  runCommand: RunCommand,
  argv: string[],
  inputOrOptions?: string | { input?: string; signal?: AbortSignal; onOutput?: (chunk: string) => void },
): Promise<CommandResult> {
  const options = typeof inputOrOptions === 'string' ? { input: inputOrOptions } : inputOrOptions;
  let output = '';
  let code: number;
  try {
    code = await runCommand(argv, {
      output: (text) => {
        output += text;
        options?.onOutput?.(text);
      },
      ...(options?.input !== undefined && { input: options.input }),
      ...(options?.signal && { signal: options.signal }),
    });
  } catch (err) {
    code = 1;
    output += (err as Error).message;
  }
  return { argv, code, output };
}

export type WorkspaceEnd = { type: 'exit'; code: number } | { type: 'agent'; agent: Agent };

export function keyPress(input: string, key: Key): KeyPress | null {
  if (input === '\x03' || (key.ctrl && input === 'c')) return { key: 'ctrl-c' };
  if (key.ctrl && input === 's') return { key: 'ctrl-s' };
  if (key.ctrl && input === 'k') return { key: 'ctrl-k' };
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

type WorkspaceProps = { env: Env; runCommand: RunCommand; installed?: (bin: string) => boolean; initialTab?: Tab; onEnd: (end: WorkspaceEnd) => void };

export function sizeOf(stdout: NodeJS.WritableStream): Size {
  const tty = stdout as Partial<NodeJS.WriteStream>;
  return { columns: tty.columns || 80, rows: tty.rows || 24 };
}

export function Workspace({ env, runCommand, installed = onPath, initialTab = 'agent', onEnd }: WorkspaceProps) {
  const { exit, suspendTerminal } = useApp();
  const { stdout } = useStdout();
  const read = () => readWorkspace(env, installed);
  const [state, setState] = useState<WorkspaceState>(() => startState(read(), sizeOf(stdout), initialTab));
  const latest = useRef(state);
  const oauthAbort = useRef<AbortController | null>(null);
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

  const captured = async (argv: string[], input?: string) => finish(await captureCommand(runCommand, argv, { input }));

  const perform = async (effect: Effect): Promise<void> => {
    switch (effect.type) {
      case 'none':
        return;
      case 'run':
        return captured(effect.argv);
      case 'run-with-input':
        return captured(effect.argv, effect.input);
      case 'start-oauth': {
        const controller = new AbortController();
        oauthAbort.current = controller;
        const argv = effect.kind === 'phantom' ? ['login'] : ['settings', 'chatgpt', 'login'];
        let seen = '';
        const res = await captureCommand(runCommand, argv, {
          signal: controller.signal,
          onOutput: (chunk) => {
            seen += chunk;
            const urlMatch = /https:\/\/\S+/.exec(seen);
            const codeMatch = /([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(seen);
            if (urlMatch || codeMatch) {
              update((s) => oauthStarted(s, { ...(urlMatch && { url: urlMatch[0] }), ...(codeMatch && { code: codeMatch[1] }) }));
            }
          },
        });
        if (controller.signal.aborted) return;
        oauthAbort.current = null;
        return finish(res);
      }
      case 'cancel-oauth':
        oauthAbort.current?.abort();
        oauthAbort.current = null;
        return update((s) => oauthCancelled(s));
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
        <Text>{tooSmallText('to use phantom')}</Text>
      </Window>
    );
  }
  const focusedRow = state.focus.at === 'row' ? state.focus.value : null;
  const topPad = state.tab === 'agent' || state.focus.at === 'help' ? 0 : state.size.rows >= 24 ? 1 : 0;
  return (
    <Window env={env} size={state.size}>
      <TabBar tab={state.tab} keyFound={state.data.phantomKeyFound} width={width} />
      <Box flexDirection="column" flexGrow={1} flexShrink={1} overflowY="hidden" paddingTop={topPad}>
        {state.focus.at === 'help' ? (
          <HelpOverlay />
        ) : state.data.problem && state.tab !== 'agent' && state.tab !== 'report' ? (
          <Notice title="local.json does not read" color="warn">
            <Text>{state.data.problem}</Text>
            <Text color="muted">Fix or delete it, then press r.</Text>
          </Notice>
        ) : state.focus.at === 'sign-in-before-launch' ? (
          <Notice title={`Sign in to start ${state.focus.name}`} color="accent">
            <Text>Phantom uses your account to choose a model for each step.</Text>
            <Text color="muted">Approve the matching code in your browser to continue.</Text>
          </Notice>
        ) : state.tab === 'agent' ? (
          <AgentsTab data={state.data} focused={focusedRow} width={width} rows={state.size.rows} />
        ) : state.tab === 'providers' ? (
          <AccountsTab state={state} width={width} />
        ) : state.tab === 'settings' ? (
          <RoutingTab state={state} width={width} />
        ) : (
          <UsageTab state={state} />
        )}
      </Box>
      {state.result && state.result.code !== 0 ? <ResultBox result={state.result} /> : null}
      <KeyLine hints={hintText(state)} width={width} status={state.transientStatus} />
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

export const openWorkspace = (env: Env, runCommand: RunCommand, initialTab: Tab = 'agent') =>
  openFullScreen((onEnd) => <Workspace env={env} runCommand={runCommand} initialTab={initialTab} onEnd={onEnd} />, runCommand);
