import type { Paint } from './style.mts';

export function wordmark(width: number, rows: number): string[] {
  const gap = Math.max(1, Math.round(width / 75));
  const inkWidth = width - gap * 6;
  const height = rows * 2;
  const stroke = Math.max(2, Math.floor(height / 4));
  const middle = Math.floor((height - stroke) / 2);

  function scanline(y: number): string {
    return [...'PHANTOM'].map((letter, index) => {
      const columns = Math.floor(inkWidth * (index + 1) / 7) - Math.floor(inkWidth * index / 7);
      const stem = Math.max(1, Math.round(columns / (letter === 'M' ? 5 : 4)));
      const crossbar = y >= middle && y < middle + stroke;
      const top = y < stroke;
      const bottom = y >= height - stroke;
      const progress = y / (height - 1);
      const diagonal = Math.round(progress * (columns - stem));
      const innerArm = Math.round(progress * (columns - stem) * 0.8);
      return Array.from({ length: columns }, (_, x) => {
        const right = columns - x - 1;
        const edge = Math.min(x, right);
        const vertical = edge < stem;
        const bevel = Math.floor(stroke * 0.7);
        switch (letter) {
          case 'P':
            return x < stem || (y < middle + stroke && (top || crossbar || right < stem) && right + Math.min(y, middle + stroke - 1 - y) >= bevel);
          case 'H': return vertical || crossbar;
          case 'A': return (vertical || top || crossbar) && edge + y >= bevel;
          case 'N': return vertical || (x >= diagonal && x < diagonal + stem);
          case 'T': return top || Math.abs(2 * x - columns + 1) <= stem;
          case 'O': return (vertical || top || bottom) && edge + Math.min(y, height - 1 - y) >= bevel;
          case 'M': return vertical || (progress <= 0.65 && edge >= innerArm && edge < innerArm + stem);
        }
      }).map((pixel) => pixel ? '1' : '0').join('');
    }).join('0'.repeat(gap));
  }

  return Array.from({ length: rows }, (_, row) => {
    const upper = scanline(row * 2);
    const lower = scanline(row * 2 + 1);
    return [...upper].map((pixel, x) => pixel === '1' ? (lower[x] === '1' ? '█' : '▀') : (lower[x] === '1' ? '▄' : ' ')).join('');
  });
}

export function brandHeader(p: Paint, expanded: boolean, status: string, endColumn: number): string[] {
  const width = (endColumn || 80) - 2;
  const title = expanded ? wordmark(width, 5).map((line) => '  ' + p.lime(line)) : ['  ' + p.bold('phantom')];
  return [...title, ...(status ? ['  ' + p.muted(status)] : []), '  ' + p.muted('Routes your coding agents to your own accounts.'.slice(0, width)), ''];
}
