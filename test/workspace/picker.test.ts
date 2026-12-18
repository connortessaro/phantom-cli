import { describe, expect, it } from 'vitest';
import { highlightedIn, movePicker, pickerHints, pickerView, type PickerFocus } from '../../src/workspace/picker.mts';

const catalog = Array.from({ length: 12 }, (_, index) => ({
  label: 'model-' + index,
  value: 'gw:model-' + index,
}));

const START: PickerFocus = { option: null, filter: '', account: undefined };

describe('searching the model picker', () => {
  it.each(Array.from({ length: catalog.length + 1 }, (_, size) => size))('shows exactly the models whose name holds the search, for a catalog of size %i', (size) => {
    const options = catalog.slice(0, size);
    for (const model of catalog) {
      const next = movePicker(START, { text: model.label }, options, [], null);
      const visible = pickerView(options, [], next.focus).models;
      expect(visible).toEqual(options.filter((candidate) => candidate.label.includes(model.label)));
    }
  });

  it('highlights the model whose name the search spells out, not only the first match', () => {
    const next = movePicker(START, { text: 'model-1' }, catalog, [], null);
    expect(next.focus.option).toBe('gw:model-1');
    const longer = movePicker(next.focus, { text: '1' }, catalog, [], null);
    expect(longer.focus.option).toBe('gw:model-11');
  });

  it('drops control characters from what the user types, and backspace takes one character off', () => {
    const typed = movePicker(START, { text: 'mo\x1bdel-2\x7f' }, catalog, [], null);
    expect(typed.focus.filter).toBe('model-2');
    expect(movePicker(typed.focus, { key: 'backspace' }, catalog, [], null).focus.filter).toBe('model-');
  });
});

describe('the provider list counts what the filter shows', () => {
  it('each group lists exactly the models the search matches', () => {
    const options = [...catalog, { label: 'glm-5.4', value: 'zai:glm-5.4' }];
    const view = pickerView(options, [], { ...START, filter: 'model-1' });
    expect(view.accounts.map((group) => [group.account, group.models.map((model) => model.label)])).toEqual([
      ['gw', ['model-1', 'model-10', 'model-11']],
      ['zai', []],
    ]);
    expect(view.models).toEqual(view.accounts[0].models);
  });

  it('groups a model under the account before the first colon, and leaves out an option that names no account', () => {
    const options = [{ label: 'openai/gpt-5.5:thinking', value: 'gw:openai/gpt-5.5:thinking' }, { label: 'stray', value: 'stray' }];
    expect(pickerView(options, [], START).accounts.map((group) => [group.account, group.models.map((model) => model.value)])).toEqual([['gw', ['gw:openai/gpt-5.5:thinking']]]);
  });

  it('a group with matches comes before a group with none', () => {
    const options = [{ label: 'a-model', value: 'alpha:a-model' }, { label: 'z-model', value: 'zeta:z-model' }];
    expect(pickerView(options, [], { ...START, filter: 'z-' }).accounts.map((group) => group.account)).toEqual(['zeta', 'alpha']);
  });
});

describe('highlightedIn', () => {
  it('keeps the highlighted model while it is listed, else falls to the first, else null', () => {
    expect(highlightedIn(catalog, 'gw:model-3')).toBe('gw:model-3');
    expect(highlightedIn(catalog, 'gw:gone')).toBe('gw:model-0');
    expect(highlightedIn([], 'gw:model-3')).toBeNull();
  });
});

describe('pickerHints', () => {
  it('names the keys for the models list and for the provider list', () => {
    expect(pickerHints(START, 'save')).toBe('← providers  ↑↓ move  ↵ save  esc close');
    expect(pickerHints({ ...START, browsingProviders: true }, 'save')).toBe('↑↓ provider  → models  esc close');
  });
});
