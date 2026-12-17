import type { Provider } from '../cli/accounts.mts';
import { Box, Text } from './colors.tsx';
import { modelInputPrice, targetLabel, type ModelOptions, type Option } from './data.mts';
import { cut, windowAround } from './parts.tsx';
import { pickerView, type PickerFocus } from './picker.mts';
import { FIRST_SCOPE, SCOPES } from './scope.mts';
import type { Size } from './step.mts';

type PickerProps = {
  focus: PickerFocus;
  providers: Provider[];
  options: Option[];
  models: ModelOptions;
  current: string | null;
  size: Size;
  tier: string;
};

const SCOPE_LABEL = { phantom: 'All', 'phantom:free': 'Free', 'phantom:zdr': 'ZDR' } as const;

export function ModelPicker({ focus, providers, options, models, current, size, tier }: PickerProps) {
  const { accounts, active, models: choices, selected, manual } = pickerView(options, providers, focus);
  const width = size.columns - 4;
  const providerWidth = Math.min(32, Math.floor(width * 0.39));
  const modelWidth = width - providerWidth - 3;
  const height = Math.max(3, size.rows - 12);
  const providerWindow = windowAround(accounts, active ? accounts.indexOf(active) : 0, height);
  const index = choices.findIndex((model) => model.value === selected);
  const modelWindow = windowAround(choices, Math.max(0, index), height);
  const problem = models.status === 'ready' ? models.problems[0] : null;
  const filterNarrows = Boolean(active?.gateway) && focus.scope !== FIRST_SCOPE;
  const empty =
    models.status === 'loading'
      ? 'Loading models…'
      : manual
        ? 'Use ' + manual
        : focus.filter && filterNarrows
          ? `No ${SCOPE_LABEL[focus.scope]} models match. ⌫ clears the search, → changes the filter.`
          : focus.filter
            ? 'No matches. ⌫ clears the search.'
            : filterNarrows
              ? `No ${SCOPE_LABEL[focus.scope]} models here. → changes the filter.`
              : 'Check your provider connection.';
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
          <Text bold color={focus.browsingProviders ? 'accentBright' : 'accentDim'}>
            PROVIDERS
          </Text>
          {providerWindow.shown.map((group) => {
            const on = active === group;
            const count = String(group.models.length);
            return (
              <Box key={group.account} justifyContent="space-between" backgroundColor={on && focus.browsingProviders ? 'selected' : undefined}>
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
            {active?.gateway ? (
              <Box gap={1}>
                {SCOPES.map((scope) => (
                  <Text key={scope} bold={focus.scope === scope} color={scope === focus.scope ? 'onAccent' : 'muted'} backgroundColor={scope === focus.scope ? 'accent' : undefined}>
                    {' ' + SCOPE_LABEL[scope] + ' '}
                  </Text>
                ))}
              </Box>
            ) : (
              <Text bold color={focus.browsingProviders ? 'accentDim' : 'accentBright'}>
                MODELS
              </Text>
            )}
            {selected ? (
              <Text color="muted">
                {index + 1}/{choices.length}
              </Text>
            ) : null}
          </Box>
          {!choices.length ? <Text color="muted">{empty}</Text> : null}
          {modelWindow.shown.map((model) => {
            const on = !focus.browsingProviders && model.value === selected;
            const price = modelInputPrice(model);
            const detail = model.phantomAi
              ? [focus.scope !== 'phantom:free' && model.phantomAi.free && 'Free', focus.scope !== 'phantom:zdr' && model.phantomAi.zdr && 'ZDR']
                  .filter(Boolean)
                  .join(' · ')
              : price && price > 0
                ? '$' + price + '/1M input'
                : '';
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
