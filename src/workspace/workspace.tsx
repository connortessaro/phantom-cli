import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { render, useApp, useInput, usePaste, useStdout, type Key } from 'ink';
import { approveConnection, reviewConnection } from '../bridge/connection.mts';
import { refreshCatalogInBackground } from '../catalog/catalog.mts';
import type { RunCommand } from '../core/helpers.mts';
import type { Env } from '../core/state.mts';
import { colorOn } from '../core/style.mts';
import { onPath, type Agent } from '../agents/command.mts';
import { statSync } from 'node:fs';
import { readRequests } from '../local/report.mts';
import { requestLogPaths } from '../local/request-log.mts';
import { usageFor, loadModelOptions, readWorkspace, readWorkspaceActivity } from './data.mts';
import { Box, ColorsOn, Text } from './colors.tsx';
import { KeyLine, Notice, TabBar } from './parts.tsx';
import { MIN_COLUMNS, MIN_ROWS, contentTopPadding, tooSmall, type Size } from './layout.mts';
import { TAB_ORDER, type CommandResult, type Effect, type KeyPress, type Tab, type TabState, type WorkspaceState } from './state.mts';
import { commandDone, commandLine, effectFailed, hintText, oauthCancelled, oauthStarted, resized, resultText, startState, step, withData, withModels } from './step.mts';
import { TABS } from './tabs.tsx';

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
  ['tab  shift+tab', 'Next and previous tab. ← → switch tabs too, except where they choose an option.'],
  ['← →', 'Choose the history range or a button when one is highlighted.'],
  ['↑ ↓', 'Move up and down within a tab, a list or a picker.'],
  ['↵  space', 'Review or start an agent, open a picker, or press a button.'],
  ['s  h', 'Inspect live sessions. On Sessions, h opens history.'],
  ['o  p', 'On Home, turn routing on or off, or pause and resume for all projects.'],
  ['d', 'On Home, review a one-time launch without PHANTOM.'],
  ['1-4', 'Choose an agent on Home.'],
  ['/  a', 'Filter providers. Add a provider.'],
  ['c  k  x', 'On Providers: connect with a key or sign in, use a Keychain item, remove a saved key (it asks first).'],
  ['m', 'Choose models for a provider.'],
  ['ctrl+k', 'While typing a key: switch between pasting a key and naming a Keychain item.'],
  ['esc  r  q', 'Esc closes this help, or goes back to Home. With help closed, r reloads and q quits.'],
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

const TAB_LABELS = TAB_ORDER.map((tab) => TABS[tab].label);

/** The open tab's view, or the keyboard help over it. */
function TabContent<T extends Tab>({ state, width }: { state: TabState<T>; width: number }) {
  const { View } = TABS[state.tab];
  return state.focus.at === 'help' ? <HelpOverlay /> : <View state={state} width={width} />;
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

export const tooSmallText = (purpose: string) => `Make the window at least ${MIN_COLUMNS} columns by ${MIN_ROWS} rows ${purpose} (esc leaves).`;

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

export type WorkspaceEnd = { type: 'exit'; code: number } | { type: 'agent'; agent: Agent; direct?: boolean };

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

type WorkspaceProps = { env: Env; runCommand: RunCommand; installed?: (bin: string) => boolean; initialTab?: Tab; initialAgent?: Agent; onEnd: (end: WorkspaceEnd) => void };

export function sizeOf(stdout: NodeJS.WritableStream): Size {
  const tty = stdout as Partial<NodeJS.WriteStream>;
  return { columns: tty.columns || 80, rows: tty.rows || 24 };
}

export function Workspace({ env, runCommand, installed = onPath, initialTab = 'agent', initialAgent, onEnd }: WorkspaceProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const read = () => readWorkspace(env, installed);
  const [state, setState] = useState<WorkspaceState>(() => {
    const initial = startState(read(), sizeOf(stdout), initialTab);
    if (!initialAgent || initial.tab !== 'agent') return initial;
    const selected = { ...initial, preferredAgent: initialAgent, focus: { at: 'agent' as const, agent: initialAgent } };
    const next = step(selected, { key: 'enter' });
    if (next.effect.type !== 'review-connection') return next.state;
    const review = reviewConnection(env, initialAgent, true);
    return { ...selected, focus: { at: 'review-connection', review, highlighted: 'cancel' } };
  });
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

  const visibleTab = state.tab;
  useEffect(() => {
    if (visibleTab !== 'agent' && visibleTab !== 'report') return;
    let previousLog: string | undefined;
    const refresh = () => {
      const live = readWorkspaceActivity(env);
      update((s) => {
        const data = { ...s.data, live };
        if (visibleTab === 'report' && data.localLog && !data.problem) {
          try {
            const info = statSync(requestLogPaths(env).current, { throwIfNoEntry: false });
            const stamp = [info?.mtimeMs, info?.size, Math.floor(Date.now() / 60000)].join('/');
            if (previousLog !== stamp) {
              Object.assign(data, usageFor(readRequests(env), Date.now()));
              previousLog = stamp;
            }
          } catch {
            previousLog = undefined;
          }
        }
        return withData(s, data);
      });
    };
    refresh();
    const timer = setInterval(refresh, 1000);
    return () => clearInterval(timer);
  }, [env, visibleTab]);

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
        const argv = ['settings', 'chatgpt', 'login'];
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
      case 'review-connection': {
        const review = reviewConnection(env, effect.agent, true);
        return update((s) => s.tab === 'agent' ? { ...s, focus: { at: 'review-connection', review, highlighted: 'cancel' } } : s);
      }
      case 'approve-and-start':
        approveConnection(env, effect.review);
        onEnd({ type: 'agent', agent: effect.review.agent });
        return exit();
      case 'start-folder-agent':
        onEnd({ type: 'agent', agent: effect.agent, ...(effect.direct && { direct: true }) });
        return exit();
      case 'load-models': {
        const models = await loadModelOptions(env, latest.current.data.providers);
        return update((s) => withModels(s, models));
      }
      case 'reload':
        return update((s) => withData(s, read()));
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
  const topPad = state.focus.at === 'help' ? 0 : contentTopPadding(state.tab, state.size);
  return (
    <Window env={env} size={state.size}>
      <TabBar labels={TAB_LABELS} active={TABS[state.tab].label} width={width} />
      <Box flexDirection="column" flexGrow={1} flexShrink={1} overflowY="hidden" paddingTop={topPad}>
        <TabContent state={state} width={width} />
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
  const argv = ['shell', ended.agent, ended.direct ? '--direct' : '--require-connection', '--'];
  return { ...ended, code: await runCommand(argv) };
}

export const openWorkspace = (env: Env, runCommand: RunCommand, initialTab: Tab = 'agent', initialAgent?: Agent) =>
  openFullScreen((onEnd) => <Workspace env={env} runCommand={runCommand} initialTab={initialTab} initialAgent={initialAgent} onEnd={onEnd} />, runCommand);
