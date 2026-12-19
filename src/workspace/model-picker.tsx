import type { ModelPickerFocus, TabState } from './state.mts';
import { pickerValue } from './settings-tab.mts';
import { Box, Text } from './colors.tsx';
import { modelInputPrice, targetLabel } from './data.mts';
import { cut } from '../core/style.mts';
import { windowAround } from './parts.tsx';
import { pickerView, tierOptions } from './picker.mts';

export function ModelPicker({ state, focus }: { state: TabState<'settings' | 'agent'>; focus: ModelPickerFocus }) {
  const { size, models, data: { providers } } = state;
  const tier = focus.row;
  const current = pickerValue(state, tier);
  const options = tierOptions(state, tier, focus.account);
  const { accounts, active, models: choices, selected, manual } = pickerView(options, providers, focus);
  const browsingProviders = focus.column === 'providers';
  const width = size.columns - 4;
  const providerWidth = Math.min(32, Math.floor(width * 0.39));
  const modelWidth = width - providerWidth - 3;
  const height = Math.max(3, size.rows - 12);
  const providerWindow = windowAround(accounts, active ? accounts.indexOf(active) : 0, height);
  const index = choices.findIndex((model) => model.value === selected);
  const modelWindow = windowAround(choices, Math.max(0, index), height);
  const problem = models.status === 'ready' ? models.problems[0] : null;
  const empty = models.status === 'loading' ? 'Loading models…' : manual ? 'Use ' + manual : focus.filter ? 'No matches. ⌫ clears the search.' : 'Check your provider connection.';
  return (
    <Box flexDirection="column" paddingX={2}>
      <Box justifyContent="space-between">
        <Text>
          <Text color="accent">▌</Text>
          <Text bold color="accent">{` ${tier === 'standard' ? 'STANDARD' : 'FRONTIER'} MODEL`}</Text>
        </Text>
        {current ? <Text color="muted">{cut('✓ Current  ' + targetLabel(current, providers), width - 18)}</Text> : null}
      </Box>
      <Text color="accent">
        › <Text color={focus.filter ? 'text' : 'muted'}>{focus.filter ? focus.filter.slice(4 - width) : 'Search models or type account:model'}</Text>▏
      </Text>
      <Box marginTop={1}>
        <Box flexDirection="column" width={providerWidth}>
          <Text bold color={browsingProviders ? 'accentBright' : 'accentDim'}>
            PROVIDERS
          </Text>
          {providerWindow.shown.map((group) => {
            const on = active === group;
            const count = String(group.models.length);
            return (
              <Box key={group.account} justifyContent="space-between" backgroundColor={on && browsingProviders ? 'selected' : undefined}>
                <Text bold={on} color={on ? 'accent' : 'text'}>
                  {on ? '▸ ' : '  '}
                  {cut(group.name, providerWidth - count.length - 3)}
                </Text>
                <Text color="muted">{count}</Text>
              </Box>
            );
          })}
        </Box>
        <Box width={modelWidth} marginLeft={3} flexDirection="column">
          <Box justifyContent="space-between">
            <Text bold color={browsingProviders ? 'accentDim' : 'accentBright'}>
              MODELS
            </Text>
            {selected ? (
              <Text color="muted">
                {index + 1}/{choices.length}
              </Text>
            ) : null}
          </Box>
          {!choices.length ? <Text color="muted">{empty}</Text> : null}
          {modelWindow.shown.map((model) => {
            const on = !browsingProviders && model.value === selected;
            const price = modelInputPrice(model);
            const detail = price && price > 0 ? '$' + price + '/1M input' : '';
            const badge = model.label.length + detail.length + 5 <= modelWidth ? detail : '';
            return (
              <Box key={model.value} backgroundColor={on ? 'selected' : undefined} justifyContent="space-between">
                <Text color={on ? 'accent' : 'text'} bold={on}>
                  {on ? '▸ ' : '  '}
                  {current === model.value ? '✓ ' : '  '}
                  {cut(model.label, modelWidth - badge.length - 5)}
                </Text>
                <Text color="muted">{badge}</Text>
              </Box>
            );
          })}
        </Box>
      </Box>
      {problem ? <Text color="warn">{cut(problem, width)}</Text> : null}
    </Box>
  );
}
