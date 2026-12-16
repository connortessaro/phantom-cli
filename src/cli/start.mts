// docs: What `phantom` alone prints without a terminal (three lines: the agents that route on your own accounts and are on PATH, or that none is, settings, report, under the ghost header when stdout takes colour), and the guess at a mistyped command. Reads no network, so it prints at once, even offline
import { AGENTS, ROUTES_HERE, onPath } from '../agents/command.mts';
import { brandHeader } from '../core/brand.mts';
import type { Env } from '../core/state.mts';
import { paint } from '../core/style.mts';

const AGENT_NAMES = ROUTES_HERE.map((agent) => AGENTS[agent].name);

const NONE_INSTALLED = `Start an agent: none found. Install ${AGENT_NAMES.slice(0, -1).join(', ')} or ${AGENT_NAMES.at(-1)}, then run phantom again.`;

export function startScreen(env: Env, color: boolean, installed: (bin: string) => boolean = onPath): string {
  const p = paint(env, color);
  const found = ROUTES_HERE.filter((agent) => installed(AGENTS[agent].bin));
  return [
    ...(color ? ['', ...brandHeader(p, color, '', 0)] : []),
    found.length ? `Start an agent: ${found.map((agent) => p.cyan(`phantom ${agent}`)).join(', ')}` : NONE_INSTALLED,
    `Settings: ${p.cyan('phantom settings')}`,
    `Report: ${p.cyan('phantom report --since 1d')}`,
  ].join('\n');
}

export function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

export function closestCommand(typed: string, names: readonly string[]): string | null {
  const t = typed.toLowerCase();
  let best: string | null = null;
  let bestScore = 3;
  for (const name of names) {
    const score = editDistance(t, name) + (name[0] === t[0] ? 0 : 0.5);
    if (score < bestScore) [best, bestScore] = [name, score];
  }
  return best;
}
