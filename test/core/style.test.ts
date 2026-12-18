import { describe, it, expect } from 'vitest';
import { colorOn, cut, cutMiddle, paint, paintCommands, unstyled } from '../../src/core/style.mts';

describe('core/style', () => {
  it('colors only a terminal, and NO_COLOR, TERM=dumb and FORCE_COLOR decide over that', () => {
    expect(colorOn({}, true)).toBe(true);
    expect(colorOn({}, false)).toBe(false);
    expect(colorOn({}, undefined)).toBe(false);
    expect(colorOn({ NO_COLOR: '1' }, true)).toBe(false);
    expect(colorOn({ TERM: 'dumb' }, true)).toBe(false);
    expect(colorOn({ FORCE_COLOR: '1' }, false)).toBe(true);
    expect(colorOn({ FORCE_COLOR: '0' }, true)).toBe(false);
    expect(colorOn({ NO_COLOR: '1', FORCE_COLOR: '1' }, true)).toBe(false);
  });

  it('paints nothing when off, and each style closes itself when on', () => {
    const off = paint({}, false);
    for (const style of Object.values(off)) expect(style('x')).toBe('x');
    const on = paint({}, true);
    expect(on.bold('x')).toBe('\x1b[1mx\x1b[22m');
    expect(on.dim('x')).toBe('\x1b[2mx\x1b[22m');
    expect(on.green('x')).toBe('\x1b[32mx\x1b[39m');
    expect(on.red('x')).toBe('\x1b[31mx\x1b[39m');
    expect(on.yellow('x')).toBe('\x1b[33mx\x1b[39m');
    expect(on.lime('x')).toBe('\x1b[38;5;79mx\x1b[39m');
    expect(on.cyan('x')).toBe('\x1b[38;5;45mx\x1b[39m');
    expect(paint({ COLORTERM: 'truecolor' }, true).cyan('x')).toBe('\x1b[38;2;111;216;255mx\x1b[39m');
    expect(paint({ COLORTERM: 'truecolor' }, true).green('x')).toBe('\x1b[38;2;90;201;146mx\x1b[39m');
    expect(on.muted('x')).toBe('\x1b[38;5;245mx\x1b[39m');
    expect(paint({ COLORTERM: '24bit' }, true).lime('x')).toBe('\x1b[38;2;62;230;168mx\x1b[39m');
    expect(unstyled(on.bold(on.lime('x')))).toBe('x');
  });

  it('cuts text at the end with an ellipsis, to exactly the width, and leaves text that fits alone', () => {
    expect(cut('glm-5.4', 7)).toBe('glm-5.4');
    expect(cut('deepseek/deepseek-v4.1-flash', 10)).toBe('deepseek/…');
    expect(cut('deepseek/deepseek-v4.1-flash', 10)).toHaveLength(10);
    expect(cut('abcdef', 2)).toBe('a…');
    expect(cut('abcdef', 1)).toBe('…');
    expect(cut('abcdef', 0)).toBe('');
    expect(cut('abcdef', -3)).toBe('');
    expect(cut('', 0)).toBe('');
  });

  it('shortens a long model id from the middle, keeping both ends, to exactly the width', () => {
    expect(cutMiddle('glm-5.4', 12)).toBe('glm-5.4');
    expect(cutMiddle('deepseek/deepseek-v4.1-flash-1017', 20)).toBe('deepseek/d…lash-1017');
    expect(cutMiddle('deepseek/deepseek-v4.1-flash-1017', 20)).toHaveLength(20);
    expect(cutMiddle('abcdef', 1)).toBe('a');
  });

  it('paints each phantom command in a sentence cyan, account names and placeholders included', () => {
    const p = paint({}, true);
    const cyan = (s: string) => `\x1b[38;5;45m${s}\x1b[39m`;
    expect(paintCommands(p, 'Run phantom settings key set zai to save one.')).toBe(`Run ${cyan('phantom settings key set zai')} to save one.`);
    expect(paintCommands(p, 'phantom settings key set <account>')).toBe(cyan('phantom settings key set <account>'));
    expect(paintCommands(p, 'Run phantom login, or set PHANTOM_API_KEY.')).toBe(`Run ${cyan('phantom login')}, or set PHANTOM_API_KEY.`);
  });
});
