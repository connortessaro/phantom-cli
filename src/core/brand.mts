// docs: The ghost logo (an 11 by 11 pixel map drawn two pixels to a character with half blocks, with a lime edge on its right), the one tagline, and `brandHeader`, which draws the ghost with "phantom", a status at the right and the tagline beside it. Without colour it draws no ghost: "phantom" and the status on one line, the tagline under them
import type { Paint } from './style.mts';

export const TAGLINE = 'Routes your coding agents to your own accounts.';

const GHOST_PIXELS = ['....###....', '..#######..', '.#########.', '###########', '##..###..##', '##..###..##', '###########', '###########', '###########', '###########', '##.##.##.##'];

const HALF_BLOCK: Record<string, string> = { '##': '█', '#.': '▀', '.#': '▄', '..': ' ' };

const GHOST_ROWS = Array.from({ length: Math.ceil(GHOST_PIXELS.length / 2) }, (_, row) => {
  const top = GHOST_PIXELS[row * 2];
  const bottom = GHOST_PIXELS[row * 2 + 1] ?? '.'.repeat(top.length);
  return [...top].map((pixel, column) => HALF_BLOCK[pixel + bottom[column]]).join('');
});

const GHOST_EDGE = [' ', '▖', '▌', '▌', '▌', ' '];

const GHOST_WIDTH = GHOST_PIXELS[0].length + 1;

const TEXT_COLUMN = 2 + GHOST_WIDTH + 2;

const fit = (text: string, room: number) => (text.length <= room ? text : room > 1 ? text.slice(0, room - 1) + '…' : '');

export function brandHeader(p: Paint, color: boolean, status: string, endColumn: number): string[] {
  const lead = color ? TEXT_COLUMN : 2;
  const room = endColumn ? endColumn - lead : Infinity;
  const gap = Number.isFinite(room) ? room - 'phantom'.length - status.length : 2;
  const statusBeside = !status || gap >= 2;
  const nameRow = status && statusBeside ? `${p.bold('phantom')}${' '.repeat(gap)}${p.muted(status)}` : p.bold('phantom');
  const text = [nameRow, p.muted(fit(TAGLINE, room)), ...(statusBeside ? [] : [p.muted(fit(status, room))])];
  if (!color) return [...text.map((line) => `  ${line}`), ''];
  const beside = ['', '', ...text];
  return [...GHOST_ROWS.map((body, row) => `  ${p.white(body)}${GHOST_EDGE[row] === ' ' ? ' ' : p.lime(GHOST_EDGE[row])}${beside[row] ? `  ${beside[row]}` : ''}`.replace(/ +$/, '')), ''];
}
