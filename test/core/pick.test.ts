import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { Cancelled, canPick, choose, keyboard, matching, type PickIo } from '../../src/core/pick.mts';
import { scriptedKeys } from '../helpers/scripted-keys.ts';
import { unstyled } from '../../src/core/style.mts';

function picker(keys: string[]): { io: PickIo; out: () => string } {
  let out = '';
  return { io: { write: (s) => void (out += s), env: { NO_COLOR: '1' }, keys: scriptedKeys(keys) }, out: () => out };
}

const FRUIT = [
  { label: 'Apple', hint: 'red', value: 'a' },
  { label: 'Banana', value: 'b' },
  { label: 'Cherry', value: 'c' },
];

describe('core/pick', () => {
  it('picks only for a person at a terminal, never in CI', () => {
    expect(canPick({}, true, true)).toBe(true);
    expect(canPick({}, true, false)).toBe(false);
    expect(canPick({}, false, true)).toBe(false);
    expect(canPick({ CI: 'true' }, true, true)).toBe(false);
    expect(canPick({ CI: '0' }, true, true)).toBe(true);
  });

  it('moves with arrows and j/k, wraps around, ignores other keys, and returns what Enter chose', async () => {
    const down = picker(['down', 'x', 'j', 'return']);
    expect(await choose(down.io, 'Fruit?', FRUIT)).toBe('c');
    const wrap = picker(['up', 'return']);
    expect(await choose(wrap.io, 'Fruit?', FRUIT)).toBe('c');
    const back = picker(['k', 'tab', 'tab', 'return']);
    expect(await choose(back.io, 'Fruit?', FRUIT, 1)).toBe('c');
    expect(await choose(picker(['shift-tab', 'shift-tab', 'return']).io, 'Fruit?', FRUIT)).toBe('b');
    expect(unstyled(down.out())).toContain('? Fruit? Cherry');
    expect(down.out()).toContain('\x1b[?25l');
    expect(down.out().endsWith('\n\x1b[?25h')).toBe(true);
    expect(unstyled(down.out())).toContain('❯ Apple');
    expect(unstyled(down.out())).toContain('↑↓ or tab move · enter choose · esc back · ctrl+c stop');
  });

  it('Esc or q goes back (null), saying back or quit as the screen does; Ctrl+C stops everything', async () => {
    for (const key of ['escape', 'q']) {
      const p = picker([key]);
      expect(await choose(p.io, 'Fruit?', FRUIT)).toBeNull();
      expect(unstyled(p.out())).toContain('? Fruit? back');
    }
    const quit = picker(['escape']);
    expect(await choose({ ...quit.io, esc: 'quit' }, 'Fruit?', FRUIT)).toBeNull();
    expect(unstyled(quit.out())).toContain('? Fruit? quit');
    expect(unstyled(quit.out())).toContain('esc quit');
    const cancel = picker(['escape']);
    expect(await choose({ ...cancel.io, esc: 'cancel' }, 'Fruit?', FRUIT)).toBeNull();
    expect(unstyled(cancel.out())).toContain('? Fruit? cancelled');
    expect(unstyled(cancel.out())).toContain('esc cancel');
    expect(await choose(picker([]).io, 'Fruit?', FRUIT)).toBeNull();
    const stop = picker(['ctrl-c']);
    await expect(choose(stop.io, 'Fruit?', FRUIT)).rejects.toBeInstanceOf(Cancelled);
    expect(unstyled(stop.out())).toContain('? Fruit? cancelled');
  });

  it('reads the real keyboard by key name, and leaves the terminal as it found it', async () => {
    const fake = Object.assign(new EventEmitter(), {
      isTTY: true,
      isRaw: false,
      setRawMode(on: boolean) {
        this.isRaw = on;
        return this;
      },
      resume() {},
      pause() {},
    });
    const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    Object.defineProperty(process, 'stdin', { value: fake, configurable: true });
    try {
      const keys = keyboard();
      expect(fake.isRaw).toBe(true);
      fake.emit('keypress', undefined, { name: 'down' });
      expect(await keys.next()).toBe('down');
      const later = keys.next();
      fake.emit('keypress', undefined, { name: 'enter' });
      expect(await later).toBe('return');
      fake.emit('keypress', undefined, { name: 'c', ctrl: true });
      expect(await keys.next()).toBe('ctrl-c');
      fake.emit('keypress', undefined, { name: 'tab', shift: true });
      expect(await keys.next()).toBe('shift-tab');
      fake.emit('keypress', 'é', {});
      expect(await keys.next()).toBe('é');
      keys.close();
      expect(fake.isRaw).toBe(false);
      expect(fake.listenerCount('keypress')).toBe(0);
    } finally {
      Object.defineProperty(process, 'stdin', original);
    }
  });

  describe('matching: a long list narrowed by typing', () => {
    const MODELS = ['anthropic/claude-sonnet-5.5-batch', 'anthropic/claude-sonnet-5.5', 'deepseek/deepseek-v4.1-flash-1017', 'deepseek/deepseek-v4.1-flash-1017-fast'].map((id) => ({ label: id, value: id }));

    it('matching: by label or hint, any case, an exact label first, the rest in order', () => {
      expect(matching(MODELS, 'SONNET').map((c) => c.value)).toEqual(['anthropic/claude-sonnet-5.5-batch', 'anthropic/claude-sonnet-5.5']);
      expect(matching(MODELS, 'anthropic/claude-sonnet-5.5')[0].value).toBe('anthropic/claude-sonnet-5.5');
      expect(matching(FRUIT, 'red').map((c) => c.value)).toEqual(['a']);
      expect(matching(FRUIT, '  ')).toBe(FRUIT);
    });
  });
});
