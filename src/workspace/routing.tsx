import type { ReactNode } from 'react';
import { Box, Text } from './colors.tsx';
import { wordWrap } from '../core/wrap.mts';
import { consentParagraphGap, wrappedConsentParagraphs } from './layout.mts';
import { accountStillNeeds } from '../cli/accounts.mts';
import { SENSITIVITIES, type Sensitivity } from '../local/config.mts';
import { CHECKBOX_ROW, FRONTIER_USE, providerOfTarget, targetLabel } from './data.mts';
import { cut } from '../core/style.mts';
import { Buttons, Notice, ProblemNotice, Rule } from './parts.tsx';
import { ModelPicker } from './model-picker.tsx';
import { tierOptions } from './picker.mts';
import { rowValue } from './settings-tab.mts';
import type { ModelTierRow, Shared, SettingsRow, TabState } from './state.mts';

export const ROUTING_GROUPS: readonly { label: string; rows: readonly SettingsRow[] }[] = [
  { label: 'ROUTING', rows: ['standard', 'frontier', 'sensitivity'] },
  { label: 'DATA', rows: ['log', CHECKBOX_ROW] },
];

export const ROW_NAMES: Record<SettingsRow, string> = {
  standard: 'STANDARD',
  frontier: 'FRONTIER',
  sensitivity: 'FRONTIER USE',
  log: 'Local request log',
  'improve-ai-model': 'Improve AI model',
};

export const SENSITIVITY_HELP: Record<Sensitivity, string> = {
  balanced: 'Balanced uses Frontier after a second sign of trouble.',
  conservative: 'More switches after one hard error and stays on Frontier longer.',
  strict: 'Most switches after almost any error. Expect higher costs.',
};

export const ROW_HELP: Record<Exclude<SettingsRow, 'sensitivity'>, string> = {
  standard: 'Standard: choose a low-cost model for everyday work.',
  frontier: 'Frontier: choose a stronger model for hard steps and retries.',
  log: 'Local request log: save per-request stats on this computer for Sessions (space to toggle).',
  'improve-ai-model': "Improve AI model: share prompts and answers, with keys and token patterns removed, to improve PHANTOM's routing and models.",
};

function rowHelp(state: Shared, row: SettingsRow): string {
  if (row === 'sensitivity') return SENSITIVITY_HELP[rowValue(state, row) as Sensitivity];
  return ROW_HELP[row];
}

const NAME_WIDTH = 17;
const ROOMY_ROWS = 30;
const CARD_ROWS = 34;
const CARD_MAX_WIDTH = 112;
const SIDE_PANEL_MIN_WIDTH = 130;
const SIDE_PANEL_CARD_WIDTH = 76;

export function RoutingTab({ state, width }: { state: TabState<'settings'>; width: number }) {
  const focus = state.focus;
  const focusedRow = focus.at === 'setting' ? focus.row : null;
  const valueWidthBeside = (noteWidth: number) => Math.max(8, width - NAME_WIDTH - 10 - noteWidth);
  if (state.data.problem) return <ProblemNotice problem={state.data.problem} />;
  if (focus.at === 'model-picker') return <ModelPicker focus={focus} tier={focus.row} size={state.size} providers={state.data.providers} options={tierOptions(state, focus.row, focus.account)} models={state.models} current={rowValue(state, focus.row)} />;

  if (focus.at === 'consent') {
    return (
      <Notice title="TURN ON IMPROVE AI MODEL?" color="warn">
        <Box flexDirection="column" flexShrink={1} overflowY="hidden" gap={consentParagraphGap(state.size)}>
          {wrappedConsentParagraphs(state.data.improveAiModelAsk, state.size.columns).map((lines, k) => (
            <Text key={state.data.improveAiModelAsk[k]}>{lines.join('\n')}</Text>
          ))}
        </Box>
        <Box flexShrink={0} marginTop={1}>
          <Buttons
            buttons={[
              { value: 'cancel', label: 'Cancel' },
              { value: 'confirm', label: 'Turn on' },
            ]}
            focused={focus.highlighted}
          />
        </Box>
      </Notice>
    );
  }

  const cards = state.size.rows >= CARD_ROWS;
  if (cards) {
    const withSidePanel = width >= SIDE_PANEL_MIN_WIDTH;
    const cardWidth = withSidePanel ? SIDE_PANEL_CARD_WIDTH : Math.min(width - 4, CARD_MAX_WIDTH);
    const sidePanelWidth = width - cardWidth - 8;
    const cardOf = (row: SettingsRow) => {
      const on = row === focusedRow;
      const title = ROW_NAMES[row].toUpperCase();
      let value: ReactNode;
      if (row === 'sensitivity') {
        const current = rowValue(state, 'sensitivity');
        value = (
          <Text>
            {SENSITIVITIES.map((s, k) => (
              <Text key={s}>
                <Text color={s === current ? 'accent' : 'muted'}>{s === current ? '(●) ' : '( ) '}</Text>
                <Text bold={s === current} color={s === current ? 'accentBright' : 'muted'}>{FRONTIER_USE[s]}</Text>
                {k < SENSITIVITIES.length - 1 ? '     ' : ''}
              </Text>
            ))}
          </Text>
        );
      } else if (row === 'log' || row === CHECKBOX_ROW) {
        const checked = rowValue(state, row) === 'on';
        const note = row === 'log' ? 'saved on this computer for Sessions' : '';
        value = (
          <Text>
            <Text bold color={checked ? 'accent' : 'muted'}>{checked ? '[✓] On' : '[ ] Off'}</Text>
            {note ? <Text color="muted">{`   ${note}`}</Text> : null}
          </Text>
        );
      } else {
        const pending = Boolean(state.pendingTiers[row]) && !state.data.saved.standard;
        const target = rowValue(state, row);
        const provider = providerOfTarget(target, state.data.providers);
        const stillNeeds = provider ? accountStillNeeds(provider) : null;
        const note = pending ? `pick ${row === 'standard' ? 'Frontier' : 'Standard'} to save` : stillNeeds ? `! ${stillNeeds}` : '';
        value = (
          <Text>
            <Text bold color={pending ? 'warn' : undefined}>{cut(targetLabel(target, state.data.providers), cardWidth - 10 - note.length)}</Text>
            <Text color="accentDim">  ▾</Text>
            {note ? <Text bold color="warn">{`   ${note}`}</Text> : null}
          </Text>
        );
      }
      return (
        <Box key={row} flexDirection="column" width={cardWidth} marginX={2} paddingX={2} borderStyle="round" borderColor={on ? 'accent' : 'accentDeep'}>
          <Text bold color={on ? 'accentBright' : 'accentDim'}>{`${on ? '▸ ' : '  '}${title}`}</Text>
          <Text>{'  '}{value}</Text>
        </Box>
      );
    };
    const labelOf = (row: ModelTierRow) => targetLabel(rowValue(state, row), state.data.providers);
    const sensitivity = rowValue(state, 'sensitivity') as Sensitivity;
    const helpPanel = (
      <Notice title={focusedRow ? ROW_NAMES[focusedRow].toUpperCase() : 'SETTINGS'} color="accent">
        <Text color="muted">{focusedRow ? rowHelp(state, focusedRow) : ' '}</Text>
      </Notice>
    );
    const cardColumn = (
      <Box flexDirection="column">
        {ROUTING_GROUPS.map((group) => (
          <Box key={group.label} flexDirection="column" flexShrink={0} marginBottom={1}>
            <Rule width={withSidePanel ? cardWidth + 4 : width} label={group.label === 'ROUTING' && state.data.projectOverrides ? 'DEFAULTS · .agents/phantom.toml overrides these' : group.label} />
            {group.rows.map(cardOf)}
          </Box>
        ))}
        {withSidePanel ? null : helpPanel}
      </Box>
    );
    if (!withSidePanel) return cardColumn;
    return (
      <Box>
        {cardColumn}
        <Box flexDirection="column" width={sidePanelWidth} flexShrink={0}>
          <Rule width={sidePanelWidth} label="HOW A REQUEST IS ROUTED" indent={0} />
          <Box flexDirection="column" marginTop={1} paddingLeft={2}>
            <Text bold color="accentDim">1  STANDARD</Text>
            <Text>{`   ${cut(labelOf('standard'), sidePanelWidth - 8)}`}</Text>
            <Text color="muted">{'   everyday work'}</Text>
            <Text color="muted">{'   │'}</Text>
            <Text color="muted">{'   ▼  a hard step or an error'}</Text>
            <Text bold color="accentDim">2  FRONTIER</Text>
            <Text>{`   ${cut(labelOf('frontier'), sidePanelWidth - 8)}`}</Text>
            <Text color="muted">{'   hard steps and retries'}</Text>
          </Box>
          <Box marginTop={1} flexDirection="column">
            <Rule width={sidePanelWidth} label="FRONTIER USE" indent={0} />
            <Box marginTop={1} paddingLeft={2} flexDirection="column">
              <Text>{wordWrap(SENSITIVITY_HELP[sensitivity], sidePanelWidth - 4).join('\n')}</Text>
            </Box>
          </Box>
          {focusedRow === 'log' || focusedRow === CHECKBOX_ROW ? (
            <Box marginTop={1} flexDirection="column">
              <Rule width={sidePanelWidth} label={ROW_NAMES[focusedRow]} indent={0} />
              <Box marginTop={1} paddingLeft={2} flexDirection="column">
                <Text color="muted">{wordWrap(rowHelp(state, focusedRow), sidePanelWidth - 4).join('\n')}</Text>
              </Box>
            </Box>
          ) : null}
        </Box>
      </Box>
    );
  }

  const roomy = state.size.rows >= ROOMY_ROWS;
  const rowStyle = (on: boolean) => ({ backgroundColor: on ? ('selected' as const) : undefined });
  const marker = (on: boolean) => (
    <Text bold color="accent">
      {on ? '  ▸ ' : '    '}
    </Text>
  );
  return (
    <Box flexDirection="column">
      {ROUTING_GROUPS.map((group, groupIndex) => (
        <Box key={group.label} flexDirection="column" flexShrink={0} marginTop={groupIndex > 0 && roomy ? 1 : 0}>
          <Rule width={width} label={group.label === 'ROUTING' && state.data.projectOverrides ? 'DEFAULTS · .agents/phantom.toml overrides these' : group.label} />
          <Box flexDirection="column" marginTop={roomy ? 1 : 0}>
            {group.rows.map((row) => {
              const on = row === focusedRow;
              if (row === 'sensitivity') {
                const current = rowValue(state, 'sensitivity');
                return (
                  <Text key={row} {...rowStyle(on)}>
                    {marker(on)}
                    <Text bold={on} color={on ? 'accentBright' : 'muted'}>
                      {ROW_NAMES[row].padEnd(NAME_WIDTH)}
                    </Text>
                    {SENSITIVITIES.map((s, k) => {
                      const selected = s === current;
                      return (
                        <Text key={s}>
                          <Text color={selected ? 'accent' : 'muted'}>{selected ? '(●) ' : '( ) '}</Text>
                          <Text bold={selected} color={selected ? 'accentBright' : 'muted'}>
                            {FRONTIER_USE[s]}
                          </Text>
                          {k < SENSITIVITIES.length - 1 ? '   ' : ''}
                        </Text>
                      );
                    })}
                  </Text>
                );
              }
              if (row === 'log' || row === CHECKBOX_ROW) {
                const checked = rowValue(state, row) === 'on';
                const note = row === 'log' ? 'saved locally for Sessions' : '';
                return (
                  <Text key={row} {...rowStyle(on)}>
                    {marker(on)}
                    <Text bold color={checked ? 'accent' : 'muted'}>
                      {checked ? '[✓] ' : '[ ] '}
                    </Text>
                    <Text bold={on} color={on ? 'accentBright' : checked ? 'text' : 'muted'}>
                      {ROW_NAMES[row]}
                    </Text>
                    {note ? <Text color="muted">{`  ${note}`}</Text> : null}
                  </Text>
                );
              }
              const pending = Boolean(state.pendingTiers[row]) && !state.data.saved.standard;
              const target = rowValue(state, row);
              const label = targetLabel(target, state.data.providers);
              const provider = providerOfTarget(target, state.data.providers);
              const stillNeeds = provider ? accountStillNeeds(provider) : null;
              const note = pending ? `pick ${row === 'standard' ? 'Frontier' : 'Standard'} to save` : stillNeeds ? `! ${stillNeeds}` : '';
              return (
                <Text key={row} {...rowStyle(on)}>
                  {marker(on)}
                  <Text bold={on} color={on ? 'accentBright' : 'muted'}>
                    {ROW_NAMES[row].padEnd(NAME_WIDTH)}
                  </Text>
                  <Text bold={on} color={pending ? 'warn' : undefined}>
                    {cut(label, valueWidthBeside(note ? note.length + 2 : 0))}
                  </Text>
                  <Text color="accentDim">  ▾</Text>
                  {note ? <Text bold color="warn">{`  ${note}`}</Text> : null}
                </Text>
              );
            })}
          </Box>
        </Box>
      ))}
      <Box flexShrink={0} flexDirection="column" marginTop={roomy ? 2 : 1}>
        <Notice title={focusedRow ? ROW_NAMES[focusedRow].toUpperCase() : 'SETTINGS'} color="accent">
          <Text color="muted">{focusedRow ? rowHelp(state, focusedRow) : ' '}</Text>
        </Notice>
      </Box>
    </Box>
  );
}
