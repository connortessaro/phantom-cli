// docs: The Routing tab of the settings workspace: Standard, Frontier and Sensitivity under ROUTING, each value read as "model · account" for a tier and followed by ▾, and the Improve AI model checkbox under DATA ([✓] or [ ], saying it needs a Phantom sign-in while there is no Phantom key and it is off), a row that differs from local.json marked "changed", a dropdown with a filter under the row being changed (for a model, with the Phantom AI scope bar over it), one line of help for the focused row, Save and Discard (off until a row differs) with how many changes are not saved, and the two questions: leave without saving, and turn Improve AI model on, showing what it shares
import { Box, Text } from './colors.tsx';
import { CHECKBOX_ROW, TIER_ROW_NAMES, targetLabel, type TierRow } from './data.mts';
import { Buttons, Dropdown, Notice, Rule, cut } from './parts.tsx';
import { SCOPE_BAR_ROWS, scopeBar } from './scope.mts';
import { canTurnOnImproveAiModel, changedRows, modelPool, rowValue, tierOptions, type WorkspaceState } from './step.mts';

const isTarget = (row: TierRow) => row === 'standard' || row === 'frontier';

export const ROUTING_GROUPS: readonly { label: string; rows: readonly TierRow[] }[] = [
  { label: 'ROUTING', rows: ['standard', 'frontier', 'sensitivity'] },
  { label: 'DATA', rows: [CHECKBOX_ROW] },
];

export const ROW_HELP: Record<TierRow, string> = {
  standard: 'Standard: most steps. Pick something cheap and fast.',
  frontier: 'Frontier: hard steps and retries. Pick your strongest model.',
  sensitivity: 'Sensitivity: how soon a task moves up to Frontier, and how long it stays there.',
  'improve-ai-model': "Improve AI model: share prompts and answers, secrets removed, to improve Phantom's routing and models.",
};

const NEEDS_SIGN_IN_HELP = 'Improve AI model: needs a Phantom sign-in first. Sign in on the Accounts tab, or run phantom login.';

const rowHelp = (state: WorkspaceState, row: TierRow) => (row === CHECKBOX_ROW && rowValue(state, row) === 'off' && !canTurnOnImproveAiModel(state) ? NEEDS_SIGN_IN_HELP : ROW_HELP[row]);

export const unsavedText = (count: number) => `${count} ${count === 1 ? 'change' : 'changes'} not saved`;

const NAME_WIDTH = 14;
const ROOM_BESIDE_VALUE = 19;
const ROWS_AROUND_DROPDOWN = 18;

export function RoutingTab({ state, width }: { state: WorkspaceState; width: number }) {
  const focus = state.focus;
  const changed = changedRows(state);
  const valueOf = (row: TierRow) => (!isTarget(row) ? rowValue(state, row) : rowValue(state, row) ? targetLabel(rowValue(state, row), state.data.providers) : 'not chosen');
  const valueWidth = Math.max(8, Math.min(52, width - NAME_WIDTH - ROOM_BESIDE_VALUE));
  const focusedRow = focus.at === 'row' ? (focus.value as TierRow) : focus.at === 'dropdown' ? focus.row : null;
  const bar = focus.at === 'dropdown' && isTarget(focus.row) ? scopeBar(modelPool(state), focus.scope) : undefined;
  if (focus.at === 'confirm' && 'leaveTo' in focus.ask) {
    return (
      <Notice title="Leave without saving?" color="warn">
        <Text>{changed.map((row) => TIER_ROW_NAMES[row]).join(', ')} changed and not saved.</Text>
        <Buttons buttons={[{ value: 'yes', label: 'Leave without saving' }, { value: 'no', label: 'Stay' }]} focused={focus.yes ? 'yes' : 'no'} />
      </Notice>
    );
  }
  if (focus.at === 'confirm') {
    return (
      <Notice title="Turn on Improve AI model?" color="warn">
        <Box flexShrink={1} overflowY="hidden">
          <Text>{state.data.improveAiModelNotice}</Text>
        </Box>
        <Box flexShrink={0} marginTop={1}>
          <Buttons buttons={[{ value: 'yes', label: 'Save with Improve AI model on' }, { value: 'no', label: 'Back' }]} focused={focus.yes ? 'yes' : 'no'} />
        </Box>
      </Notice>
    );
  }
  return (
    <Box flexDirection="column">
      {ROUTING_GROUPS.map((group) => (
        <Box key={group.label} flexDirection="column" flexShrink={0}>
          <Rule width={width} label={group.label} />
          {group.rows.map((row) => {
            const on = row === focusedRow;
            if (row === CHECKBOX_ROW) {
              const checked = rowValue(state, row) === 'on';
              return (
                <Text key={row} backgroundColor={on ? 'selected' : undefined}>
                  <Text bold color="accent">
                    {on ? '  ▸ ' : '    '}
                  </Text>
                  <Text bold={on} color={checked ? 'good' : 'muted'}>
                    {checked ? '[✓] ' : '[ ] '}
                  </Text>
                  <Text bold={on} color={on ? 'text' : 'muted'}>
                    {TIER_ROW_NAMES[row]}
                  </Text>
                  {!checked && !canTurnOnImproveAiModel(state) ? <Text color="muted">  needs a Phantom sign-in</Text> : null}
                  {changed.includes(row) ? <Text color="warn">  changed</Text> : null}
                </Text>
              );
            }
            return (
              <Box key={row} flexDirection="column">
                <Text backgroundColor={on ? 'selected' : undefined}>
                  <Text bold color="accent">
                    {on ? '  ▸ ' : '    '}
                  </Text>
                  <Text bold={on} color={on ? 'text' : 'muted'}>
                    {TIER_ROW_NAMES[row].padEnd(NAME_WIDTH)}
                  </Text>
                  <Text bold={on}>{cut(valueOf(row), valueWidth).padEnd(valueWidth)}</Text>
                  <Text color="muted"> ▾</Text>
                  {changed.includes(row) ? <Text color="warn">  changed</Text> : null}
                </Text>
                {focus.at === 'dropdown' && focus.row === row ? (
                  <Dropdown
                    options={tierOptions(state, row, focus.filter, focus.scope)}
                    chosen={focus.option}
                    filter={focus.filter}
                    problems={state.models.status === 'ready' && isTarget(row) ? state.models.problems : []}
                    loading={state.models.status === 'loading' && isTarget(row)}
                    height={Math.max(3, state.size.rows - ROWS_AROUND_DROPDOWN - (bar ? SCOPE_BAR_ROWS : 0))}
                    scope={bar}
                  />
                ) : null}
              </Box>
            );
          })}
        </Box>
      ))}
      <Box flexShrink={0} paddingLeft={2} marginTop={state.size.rows >= 20 ? 1 : 0}>
        <Text color="muted">{focusedRow ? cut(rowHelp(state, focusedRow), width - 4) : ' '}</Text>
      </Box>
      <Box flexShrink={0} marginTop={state.size.rows >= 20 ? 1 : 0} marginLeft={4} gap={6}>
        <Buttons
          buttons={[
            { value: 'save', label: 'Save', disabled: !changed.length },
            { value: 'discard', label: 'Discard', disabled: !changed.length },
          ]}
          focused={focus.at === 'button' ? focus.button : null}
        />
        {changed.length ? <Text color="warn">{unsavedText(changed.length)}</Text> : null}
      </Box>
    </Box>
  );
}
