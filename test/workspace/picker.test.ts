import { describe, expect, it } from 'vitest';
import { movePicker, pickerView, type PickerFocus } from '../../src/workspace/picker.mts';
import { SCOPES } from '../../src/workspace/scope.mts';

const catalog = Array.from({ length: 12 }, (_, index) => ({
  label: 'model-' + index,
  value: 'phantom:model-' + index,
  phantomAi: { free: Boolean(index & 1), zdr: Boolean(index & 2) },
}));

describe('Gateway filtering', () => {
  for (const scope of SCOPES) {
    it.each(Array.from({ length: catalog.length + 1 }, (_, size) => size))(
      'search under ' + scope + ' respects the filter for a catalog of size %i',
      (size) => {
        const options = catalog.slice(0, size);
        const focus: PickerFocus = { option: null, filter: '', scope };
        for (const model of catalog) {
          const next = movePicker(focus, { text: model.label }, options, [], null);
          const visible = pickerView(options, [], next.focus).models;
          const eligible = options.filter(
            (candidate) =>
              candidate.label.includes(model.label) &&
              (scope === 'phantom' || (scope === 'phantom:free' ? candidate.phantomAi.free : candidate.phantomAi.zdr)),
          );
          expect(visible).toEqual(eligible);
        }
      },
    );
  }
});

describe('the provider list counts what the filter shows', () => {
  it.each(SCOPES)('the Gateway group under %s counts exactly the models that scope lists', (scope) => {
    const view = pickerView(catalog, [], { option: null, filter: '', scope });
    const gateway = view.accounts.find((group) => group.gateway);
    const listed = catalog.filter((model) => scope === 'phantom' || (scope === 'phantom:free' ? model.phantomAi.free : model.phantomAi.zdr));
    expect(gateway?.models).toEqual(listed);
    expect(view.models).toEqual(listed);
  });

  it('counts a search and a scope together', () => {
    const view = pickerView(catalog, [], { option: null, filter: 'model-1', scope: 'phantom:free' });
    expect(view.accounts[0].models.map((model) => model.label)).toEqual(['model-1', 'model-11']);
  });
});
