// docs: The setup wizard, opened by `openSetupWizard` in cli/app.mts: a full-screen Ink app on stderr in the alternate screen, like the settings workspace (workspace.tsx), headed "Set up phantom" with the three steps (Accounts, Phantom AI, Tiers) on the right, done ones ticked in good green and the current one in the accent colour. It draws the state setup-step.mts keeps, feeds each key and paste to it, and carries out the effect: a command through the same `RunCommand` a script's words go through (its output kept for one outcome line, or the terminal handed back for `phantom login` and `phantom settings chatgpt login`), then a fresh read; the connected accounts' models; or leaving, with the agent started after the screen closes. Below 60 columns or 16 rows it asks for a bigger window
import { useEffect, useRef, useState } from 'react';
import { useApp, useInput, usePaste, useStdout } from 'ink';
import type { RunCommand } from '../core/helpers.mts';
import type { Env } from '../core/state.mts';
import { TIERS, TIER_NAME } from '../local/config.mts';
import { onPath } from '../agents/command.mts';
import { Box, Text } from './colors.tsx';
import { loadModelOptions, targetLabel } from './data.mts';
import { Buttons, Dropdown, KeyLine, Notice, Rule, cut, windowAround } from './parts.tsx';
import { SCOPE_BAR_ROWS, scopeBar } from './scope.mts';
import { tooSmall, type Effect } from './step.mts';
import {
  LATER,
  TIER_HINT,
  agentRows,
  modelOptions,
  modelPool,
  readSetup,
  setupCommandDone,
  setupEffectFailed,
  setupHints,
  setupOutcome,
  setupResized,
  setupStep,
  setupWithModels,
  startSetup,
  type SetupState,
  type SetupStepName,
} from './setup-step.mts';
import { captureCommand, keyPress, openFullScreen, sizeOf, tooSmallText, Window, type WorkspaceEnd } from './workspace.tsx';

const STEP_NAMES: { step: SetupStepName; name: string }[] = [
  { step: 'accounts', name: 'Accounts' },
  { step: 'phantom', name: 'Phantom AI' },
  { step: 'tiers', name: 'Tiers' },
];

function Steps({ state }: { state: SetupState }) {
  if (state.step === 'done') return <Text color="good">✓ done</Text>;
  const current = STEP_NAMES.findIndex((s) => s.step === state.step);
  return (
    <Text>
      {STEP_NAMES.map((s, k) => {
        const done = k < current || (s.step === 'phantom' && state.data.phantomSignedIn);
        const gap = k < STEP_NAMES.length - 1 ? '   ' : '';
        if (done && k !== current) return <Text key={s.step} color="good">{`✓ ${s.name}${gap}`}</Text>;
        if (k === current) return <Text key={s.step}><Text bold color="accent">{`${k + 1} ${s.name}`}</Text>{gap}</Text>;
        return <Text key={s.step} color="muted">{`${k + 1} ${s.name}${gap}`}</Text>;
      })}
    </Text>
  );
}

function Header({ state, width }: { state: SetupState; width: number }) {
  return (
    <Box flexDirection="column" flexShrink={0} width={width}>
      <Box paddingX={2}>
        <Text bold>Set up phantom</Text>
        <Box flexGrow={1} justifyContent="flex-end">
          <Steps state={state} />
        </Box>
      </Box>
      <Rule width={width} />
    </Box>
  );
}

const roomy = (state: SetupState) => state.size.rows >= 24;

function Gap({ state }: { state: SetupState }) {
  return roomy(state) ? <Text> </Text> : null;
}

const NAME_WIDTH = 20;
const ROWS_AROUND_ACCOUNTS = 10;

function AccountsStep({ state, width }: { state: SetupState; width: number }) {
  const focus = state.focus;
  const found = state.data.found;
  const offered = state.data.offered;
  const room = Math.max(2, state.size.rows - ROWS_AROUND_ACCOUNTS - (roomy(state) ? 5 : 0) - Math.max(1, found.length));
  const focusedIndex = focus.at === 'offered' ? offered.findIndex((o) => o.name === focus.name) : 0;
  const window = windowAround(offered, focusedIndex, room);
  return (
    <Box flexDirection="column">
      <Text bold>{'  Which accounts should your agents use?'}</Text>
      <Gap state={state} />
      <Rule width={width} label="FOUND ON THIS COMPUTER" />
      {found.length ? (
        found.map((f) => (
          <Text key={f.name}>
            {'    ' + cut(f.label, NAME_WIDTH - 1).padEnd(NAME_WIDTH)}
            <Text color="good">{cut(f.detail, Math.max(4, width - NAME_WIDTH - 6))}</Text>
          </Text>
        ))
      ) : (
        <Text color="muted">{'    No signed-in account or key found yet.'}</Text>
      )}
      <Gap state={state} />
      <Rule width={width} label="ADD ANOTHER" />
      {window.shown.map((o) => {
        const on = focus.at === 'offered' && focus.name === o.name;
        const field = o.signIn ? 'sign in with ChatGPT in your browser' : on ? `${o.label} key` : 'paste a key';
        return (
          <Text key={o.name} backgroundColor={on ? 'selected' : undefined}>
            <Text bold color="accent">
              {on ? '  ▸ ' : '    '}
            </Text>
            <Text bold={on}>{cut(o.label, NAME_WIDTH - 1).padEnd(NAME_WIDTH)}</Text>
            <Text color="muted">{field}</Text>
            {on && !o.signIn ? (
              <Text>
                {'  ' + '•'.repeat(Math.min(focus.typed.length, Math.max(0, width - NAME_WIDTH - field.length - 10)))}
                <Text color="accent">▎</Text>
              </Text>
            ) : null}
          </Text>
        );
      })}
      {window.above + window.below ? <Text color="muted">{`    … ${window.above + window.below} more`}</Text> : null}
      {!offered.length ? <Text color="muted">{'    Every account phantom offers here is connected.'}</Text> : null}
      <Gap state={state} />
      <Box paddingX={2}>
        <Text color="muted">{`Keys go to ${state.data.workspace.keychain ? 'the macOS Keychain' : 'a file only you can read'} when you press ↵. Models are chosen in step 3.`}</Text>
      </Box>
    </Box>
  );
}

function PhantomStep({ state }: { state: SetupState }) {
  const choice = state.focus.at === 'phantom' ? state.focus.choice : null;
  const row = (value: 'sign-in' | 'skip', label: string, hint: string) => (
    <Text backgroundColor={choice === value ? 'selected' : undefined}>
      <Text bold color="accent">
        {choice === value ? '  ▸ ' : '    '}
      </Text>
      <Text bold={choice === value}>{label.padEnd(12)}</Text>
      <Text color="muted">{hint}</Text>
    </Text>
  );
  return (
    <Box flexDirection="column">
      <Text bold>{'  Sign in to Phantom AI'}</Text>
      <Gap state={state} />
      <Box flexDirection="column" paddingX={2}>
        <Text>Phantom AI picks the tier for each step your agent takes.</Text>
        <Text>Without it, every step goes to Frontier, your most expensive model.</Text>
        <Text>Signing in is free, needs no card, and adds free models.</Text>
      </Box>
      <Text> </Text>
      {row('sign-in', 'Sign in', 'opens phantom.codes in your browser')}
      {row('skip', 'Skip', 'every step goes to Frontier')}
    </Box>
  );
}

const ROWS_AROUND_DROPDOWN = 14;

function TiersStep({ state, width }: { state: SetupState; width: number }) {
  const focus = state.focus;
  const providers = state.data.workspace.providers;
  const fieldWidth = Math.max(10, Math.min(58, width - 10));
  const connected = providers.some((p) => p.state.ready);
  const bar = focus.at === 'dropdown' ? scopeBar(modelPool(state), focus.scope) : undefined;
  return (
    <Box flexDirection="column">
      {TIERS.map((tier, k) => {
        const on = (focus.at === 'tier' || focus.at === 'dropdown') && focus.tier === tier;
        const pick = state.picks[tier];
        return (
          <Box key={tier} flexDirection="column" marginTop={k && roomy(state) ? 1 : 0}>
            <Text>
              {'  '}
              <Text bold color={tier === 'frontier' ? 'frontier' : 'text'}>
                {TIER_NAME[tier]}
              </Text>
              <Text color="muted">{cut(`  ${TIER_HINT[tier]}`, Math.max(0, width - 12))}</Text>
            </Text>
            <Text backgroundColor={on ? 'selected' : undefined}>
              <Text bold color="accent">
                {on ? '  ▸ ' : '    '}
              </Text>
              {pick ? <Text bold={on}>{cut(targetLabel(pick, providers), fieldWidth).padEnd(fieldWidth)}</Text> : <Text color="muted">{'choose a model'.padEnd(fieldWidth)}</Text>}
              <Text color="muted"> ▾</Text>
            </Text>
            {focus.at === 'dropdown' && focus.tier === tier ? (
              <Dropdown
                options={modelOptions(state, focus.filter, focus.scope)}
                chosen={focus.option}
                filter={focus.filter}
                problems={state.models.status === 'ready' ? state.models.problems : []}
                loading={state.models.status === 'loading'}
                height={Math.max(3, state.size.rows - ROWS_AROUND_DROPDOWN - (bar ? SCOPE_BAR_ROWS : 0))}
                scope={bar}
              />
            ) : null}
          </Box>
        );
      })}
      {!connected ? (
        <Box marginTop={1} paddingX={2}>
          <Text color="muted">No account is connected yet. Press shift+tab to add a key or sign in.</Text>
        </Box>
      ) : null}
    </Box>
  );
}

function DoneStep({ state, width }: { state: SetupState; width: number }) {
  const providers = state.data.workspace.providers;
  const focused = state.focus.at === 'agent' ? state.focus.value : null;
  const rows = agentRows(state.data);
  return (
    <Box flexDirection="column">
      <Text>
        {'  '}
        <Text color="good">✓</Text> <Text bold>Routing saved</Text>
      </Text>
      {TIERS.map((tier) => (
        <Text key={tier}>
          {'    '}
          <Text color="muted">{TIER_NAME[tier].padEnd(11)}</Text>
          {cut(targetLabel(state.data.workspace.saved[tier], providers), Math.max(4, width - 17))}
        </Text>
      ))}
      <Text>
        {'    '}
        <Text color="muted">Change it any time in </Text>
        <Text color="command">phantom settings</Text>
      </Text>
      <Text> </Text>
      <Text bold>{'  Start an agent now?'}</Text>
      {!state.data.agents.length ? <Text color="muted">{cut('    No coding agent phantom can start was found. Install pi, OpenCode, Claude Code or Codex.', width)}</Text> : null}
      {rows.map((value, k) => {
        const on = value === focused;
        const agent = state.data.agents.find((a) => a.agent === value);
        return (
          <Text key={value} backgroundColor={on ? 'selected' : undefined}>
            <Text bold color={on ? 'accent' : 'muted'}>
              {`  ${on ? '▸' : ' '} ${value === LATER ? 'l' : String(k + 1)}  `}
            </Text>
            <Text bold={on}>{agent ? agent.name : 'Later'}</Text>
          </Text>
        );
      })}
    </Box>
  );
}

function LeaveQuestion({ state }: { state: SetupState }) {
  const yes = state.focus.at === 'leave' && state.focus.yes;
  return (
    <Notice title="Leave setup?" color="warn">
      <Text>Your tier choices are not saved. phantom settings sets them up later.</Text>
      <Buttons buttons={[{ value: 'yes', label: 'Leave' }, { value: 'no', label: 'Stay' }]} focused={yes ? 'yes' : 'no'} />
    </Notice>
  );
}

type SetupProps = { env: Env; runCommand: RunCommand; installed?: (bin: string) => boolean; onEnd: (end: WorkspaceEnd) => void };

export function Setup({ env, runCommand, installed = onPath, onEnd }: SetupProps) {
  const { exit, suspendTerminal } = useApp();
  const { stdout } = useStdout();
  const read = () => readSetup(env, installed);
  const [state, setState] = useState<SetupState>(() => startSetup(read(), sizeOf(stdout)));
  const latest = useRef(state);
  const update = (change: (s: SetupState) => SetupState) => {
    latest.current = change(latest.current);
    setState(latest.current);
  };

  useEffect(() => {
    const onResize = () => update((s) => setupResized(s, sizeOf(stdout)));
    stdout.on('resize', onResize);
    return () => void stdout.off('resize', onResize);
  }, [stdout]);

  const perform = async (effect: Effect): Promise<void> => {
    switch (effect.type) {
      case 'none':
        return;
      case 'run':
      case 'run-with-input': {
        const result = await captureCommand(runCommand, effect.argv, effect.type === 'run-with-input' ? effect.input : undefined);
        return update((s) => setupCommandDone(s, read(), result));
      }
      case 'hand-back': {
        let code = 1;
        await suspendTerminal(async () => {
          code = await runCommand(effect.argv);
        });
        return update((s) => setupCommandDone(s, read(), { argv: effect.argv, code, output: '' }));
      }
      case 'load-models': {
        const models = await loadModelOptions(env, latest.current.data.workspace.providers);
        return update((s) => setupWithModels(s, models));
      }
      case 'reload':
        return update((s) => ({ ...s, data: read() }));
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

  const feed = (press: Parameters<typeof setupStep>[1]) => {
    const next = setupStep(latest.current, press);
    update(() => next.state);
    perform(next.effect).catch((err: unknown) => update((s) => setupEffectFailed(s, err)));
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
        <Text>{tooSmallText('to set up phantom')}</Text>
      </Window>
    );
  }
  const outcome = setupOutcome(state);
  return (
    <Window env={env} size={state.size}>
      <Header state={state} width={width} />
      <Box flexDirection="column" flexGrow={1} flexShrink={1} overflowY="hidden" paddingTop={roomy(state) ? 1 : 0}>
        {state.focus.at === 'leave' ? (
          <LeaveQuestion state={state} />
        ) : state.step === 'accounts' ? (
          <AccountsStep state={state} width={width} />
        ) : state.step === 'phantom' ? (
          <PhantomStep state={state} />
        ) : state.step === 'tiers' ? (
          <TiersStep state={state} width={width} />
        ) : (
          <DoneStep state={state} width={width} />
        )}
      </Box>
      {outcome ? (
        <Box flexShrink={0} paddingX={2}>
          <Text color={outcome.good ? 'good' : 'warn'}>{cut(outcome.text, width - 4)}</Text>
        </Box>
      ) : null}
      <KeyLine hints={setupHints(state)} width={width} />
    </Window>
  );
}

export const openSetup = (env: Env, runCommand: RunCommand) => openFullScreen((onEnd) => <Setup env={env} runCommand={runCommand} onEnd={onEnd} />, runCommand);
