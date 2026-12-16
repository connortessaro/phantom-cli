// docs: The arrow-key picker phantom draws on stderr: `choose` (a list with hints, Esc and Ctrl+C), `matching` (type to filter), `confirm` (one question, Enter for yes and Esc for no), `canPick` (only at a terminal), `keyboard`, the key source a test can replace, and `step` and `block`, the arrow keys and the redrawn block the picker on `phantom` alone shares
import { emitKeypressEvents } from 'node:readline';
import type { Env } from './state.mts';
import { colorOn, paint, type Paint } from './style.mts';

export type Choice<T> = { label: string; hint?: string; value: T };


export type KeySource = { next(): Promise<string>; close(): void };

export type PickIo = { write: (s: string) => void; env: Env; keys?: () => KeySource; esc?: 'back' | 'quit' | 'cancel'; columns?: number; rows?: number };

const fitHint = (hint: string, used: number, columns?: number) => {
  const room = (columns ?? process.stderr.columns ?? 100) - used - 1;
  return hint.length <= room ? hint : room > 3 ? hint.slice(0, room - 1) + '…' : '';
};

export class Cancelled extends Error {
  constructor() {
    super('Cancelled.');
    this.name = 'Cancelled';
  }
}

export function step(key: string): -1 | 0 | 1 {
  if (key === 'up' || key === 'k' || key === 'shift-tab') return -1;
  if (key === 'down' || key === 'j' || key === 'tab') return 1;
  return 0;
}

export function canPick(env: Env, stderrIsTTY: boolean | undefined, stdinIsTTY = Boolean(process.stdin.isTTY)): boolean {
  if (env.CI && env.CI !== 'false' && env.CI !== '0') return false;
  return Boolean(stderrIsTTY) && stdinIsTTY;
}

export function keyboard(): KeySource {
  const input = process.stdin;
  emitKeypressEvents(input);
  const wasRaw = input.isRaw;
  input.setRawMode?.(true);
  input.resume();
  const waiting: Array<(key: string) => void> = [];
  const queued: string[] = [];
  const onKey = (text: string | undefined, key: { name?: string; ctrl?: boolean; shift?: boolean } = {}) => {
    const printable = Boolean(text && text.length === 1 && text >= ' ' && !key.ctrl && (key.name === undefined || key.name.length === 1));
    const name =
      key.ctrl && key.name === 'c' ? 'ctrl-c' : key.name === 'enter' ? 'return' : key.shift && key.name === 'tab' ? 'shift-tab' : printable ? text! : (key.name ?? text ?? '');
    const resolve = waiting.shift();
    if (resolve) resolve(name);
    else queued.push(name);
  };
  input.on('keypress', onKey);
  return {
    next: () => new Promise((resolve) => (queued.length ? resolve(queued.shift()!) : waiting.push(resolve))),
    close: () => {
      input.off('keypress', onKey);
      input.setRawMode?.(wasRaw);
      input.pause();
    },
  };
}

export function block(write: (s: string) => void) {
  let height = 0;
  return (lines: string[]) => {
    const up = height > 1 ? `\x1b[${height - 1}A` : '';
    write((height ? `\r${up}\x1b[J` : '') + lines.join('\n'));
    height = lines.length;
  };
}

const asked = (p: Paint, question: string, answer = '') => `  ${p.lime('?')} ${p.bold(question)}${answer ? ` ${p.cyan(answer)}` : ''}`;

const escAnswer = (esc: PickIo['esc']) => (esc === 'quit' ? 'quit' : esc === 'cancel' ? 'cancelled' : 'back');

const keysHint = (p: Paint, words: string) => `  ${p.dim(words)}`;

export async function choose<T>(io: PickIo, question: string, choices: Choice<T>[], start = 0): Promise<T | null> {
  const p = paint(io.env, colorOn(io.env, true));
  const draw = block(io.write);
  const width = Math.max(...choices.map((c) => c.label.length)) + 3;
  let at = Math.min(Math.max(0, start), choices.length - 1);
  const frame = () => [
    asked(p, question),
    ...choices.map((c, k) =>
      k === at
        ? `  ${p.lime('❯')} ${p.bold(c.label.padEnd(width))}${p.dim(fitHint(c.hint ?? '', width + 4, io.columns))}`
        : `    ${c.label.padEnd(width)}${p.dim(fitHint(c.hint ?? '', width + 4, io.columns))}`,
    ),
    keysHint(p, `↑↓ or tab move · enter choose · esc ${io.esc ?? 'back'} · ctrl+c stop`),
  ];
  const keys = (io.keys ?? keyboard)();
  io.write('\x1b[?25l');
  try {
    draw(frame());
    for (;;) {
      const key = await keys.next();
      if (step(key)) at = (at + choices.length + step(key)) % choices.length;
      else if (key === 'return') {
        draw([asked(p, question, choices[at].label)]);
        return choices[at].value;
      } else if (key === 'escape' || key === 'q' || key === 'end') {
        draw([asked(p, question, escAnswer(io.esc))]);
        return null;
      } else if (key === 'ctrl-c') {
        draw([asked(p, question, 'cancelled')]);
        throw new Cancelled();
      } else continue;
      draw(frame());
    }
  } finally {
    io.write('\n\x1b[?25h');
    keys.close();
  }
}

export async function confirm(io: PickIo, question: string, yes: string, no: string): Promise<boolean> {
  const p = paint(io.env, colorOn(io.env, true));
  const keys = (io.keys ?? keyboard)();
  io.write(`  ${p.bold(question)}   ${p.bold(p.white('↵'))} ${p.muted(yes)}   ${p.bold(p.white('esc'))} ${p.muted(no)}`);
  try {
    for (;;) {
      const key = await keys.next();
      if (key === 'return') return true;
      if (key === 'escape' || key === 'q' || key === 'n') return false;
      if (key === 'ctrl-c') throw new Cancelled();
    }
  } finally {
    io.write('\n');
    keys.close();
  }
}

export function matching<T>(choices: Choice<T>[], text: string): Choice<T>[] {
  const needle = text.trim().toLowerCase();
  if (!needle) return choices;
  const hits = choices.filter((c) => c.label.toLowerCase().includes(needle) || (c.hint ?? '').toLowerCase().includes(needle));
  return [...hits.filter((c) => c.label.toLowerCase() === needle), ...hits.filter((c) => c.label.toLowerCase() !== needle)];
}
