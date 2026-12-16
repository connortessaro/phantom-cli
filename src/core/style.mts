// docs: Colour on stderr and stdout (off with NO_COLOR or when not a terminal), `paint` for the few colours phantom uses, each with one job (lime only for what has focus, green for success, yellow for a problem a tier depends on, red for a failure, cyan only for a command to run, muted for descriptions, and Frontier's own grey), `paintCommands`, which paints each phantom command in a sentence cyan, `cutMiddle`, which shortens a long model id from the middle, and `fitLine`/`fitText`, which wrap text to the terminal's width with a hanging indent, leaving drawn screens and JSON alone
import type { Env } from './state.mts';

/**
 * Whether to print color: only to a terminal, never with `NO_COLOR` set
 * (https://no-color.org) or on a `dumb` terminal. `FORCE_COLOR` turns it on
 * anywhere, and `FORCE_COLOR=0` turns it off.
 */
export function colorOn(env: Env, isTTY: boolean | undefined): boolean {
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR !== undefined) return env.FORCE_COLOR !== '0';
  return Boolean(isTTY) && env.TERM !== 'dumb';
}

export type Paint = {
  lime: (s: string) => string;
  bold: (s: string) => string;
  white: (s: string) => string;
  dim: (s: string) => string;
  muted: (s: string) => string;
  cyan: (s: string) => string;
  green: (s: string) => string;
  red: (s: string) => string;
  yellow: (s: string) => string;
};

const wrap = (open: string, close: string) => (s: string) => `\x1b[${open}m${s}\x1b[${close}m`;
const plain = (s: string) => s;

export function paint(env: Env, on: boolean): Paint {
  if (!on) return { lime: plain, bold: plain, white: plain, dim: plain, muted: plain, cyan: plain, green: plain, red: plain, yellow: plain };
  const truecolor = env.COLORTERM === 'truecolor' || env.COLORTERM === '24bit';
  const color = (rgb: string, fallback: string) => wrap(truecolor ? `38;2;${rgb}` : fallback, '39');
  return {
    lime: color('62;230;168', '38;5;79'),
    cyan: color('111;216;255', '38;5;45'),
    bold: wrap('1', '22'),
    white: wrap('97', '39'),
    dim: wrap('2', '22'),
    muted: color('142;144;154', '38;5;245'),
    green: color('90;201;146', '32'),
    red: color('255;114;102', '31'),
    yellow: color('224;180;80', '33'),
  };
}

export const unstyled = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

const COMMAND_IN_TEXT = /\bphantom (?:(?:config|settings)(?: (?:show|models|key(?: (?:set|use-keychain|rm|trust)(?: (?:<[^>]+>|[a-z0-9][\w.-]*))?)?|chatgpt(?: (?:login|logout))?))?|[a-z][a-z-]*)(?: --?[a-z][a-z-]*(?: <[^>]+>)?)*/g;

export const paintCommands = (p: Paint, text: string) => text.replace(COMMAND_IN_TEXT, (command) => p.cyan(command));

export function cutMiddle(text: string, width: number): string {
  if (text.length <= width) return text;
  if (width <= 1) return text.slice(0, Math.max(0, width));
  const tail = Math.floor((width - 1) / 2);
  return `${text.slice(0, width - 1 - tail)}…${tail ? text.slice(-tail) : ''}`;
}

export function fitLine(line: string, columns: number): string {
  const seen = unstyled(line);
  if (seen.length <= columns) return line;
  const lead = seen.length - seen.trimStart().length;
  const column = /^(\s*\S.*?\s{2,})\S/.exec(seen)?.[1].length;
  const mark = /^\s*[✓✗→·!◆?❯] /.exec(seen)?.[0].length;
  const hang = column !== undefined && column <= columns / 2 ? column : (mark ?? lead);
  const rows: string[] = [];
  let row = '';
  let width = 0;
  const words: string[] = [];
  for (const word of line.split(' ')) {
    const last = words.length ? unstyled(words[words.length - 1]) : '';
    if (words.length && word && (/(^|[^\w-])phantom$/.test(last) || /^-{1,2}[a-z]/.test(unstyled(word)))) words[words.length - 1] += ' ' + word;
    else words.push(word);
  }
  words.forEach((word, i) => {
    const w = unstyled(word).length;
    const blank = unstyled(row).trim() === '';
    if (i > 0 && !blank && width + 1 + w > columns) {
      rows.push(row.trimEnd());
      row = ' '.repeat(hang) + word;
      width = hang + w;
    } else if (i > 0 && blank && rows.length) {
      row += word;
      width += w;
    } else {
      row += (i > 0 ? ' ' : '') + word;
      width += (i > 0 ? 1 : 0) + w;
    }
  });
  return [...rows, row.trimEnd()].join('\n');
}

const DRAWN = /\r|\x1b\[[0-9;?]*[A-HJKSTfhlsu]/;

export function fitText(text: string, columns: number): string {
  if (!columns || DRAWN.test(text) || /^\s*[{[]/.test(text)) return text;
  return text
    .split('\n')
    .map((l) => fitLine(l, columns))
    .join('\n');
}
