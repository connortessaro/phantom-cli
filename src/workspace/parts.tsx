import type { ReactNode } from 'react';
import { VERSION } from '../core/version.mts';
import { Box, Text, useColorsOn, type Role } from './colors.tsx';
import type { ChartLine, ChartTone } from './chart.mts';
import { modelInputPrice, type Option } from './data.mts';
import { TABS, type Tab } from './step.mts';

const TAB_NAMES: Record<Tab, string> = { agent: 'AGENT', providers: 'PROVIDERS', settings: 'SETTINGS', report: 'REPORT' };

export const LEFT_BAR = { topLeft: '', top: '', topRight: '', left: '▎', right: '', bottomLeft: '', bottom: '', bottomRight: '' };

const KEY_NAMES = new Set([
  '←→',
  '←',
  '→',
  '↑↓',
  '↑',
  '↓',
  '↵',
  'esc',
  'space',
  'r',
  'q',
  'a',
  'm',
  'f',
  'c',
  'k',
  'x',
  'l',
  '/',
  '?',
  'tab',
  'shift+tab',
  'ctrl+s',
  'ctrl+c',
  'ctrl+k',
  '1-4',
]);

export function KeyHints({ text }: { text: string }) {
  const hints = text.split(/ {2,}/).filter(Boolean);
  return (
    <Text>
      {hints.map((hint, k) => {
        const key = hint.split(' ')[0];
        const gap = k < hints.length - 1 ? '   ' : '';
        if (!KEY_NAMES.has(key)) return <Text key={k} color="muted">{hint + gap}</Text>;
        return (
          <Text key={k}>
            <Text bold color="accent">{key}</Text>
            <Text color="muted">{hint.slice(key.length) + gap}</Text>
          </Text>
        );
      })}
    </Text>
  );
}

export const cut = (text: string, width: number) => (text.length <= width ? text : width <= 1 ? '…'.slice(0, width) : text.slice(0, width - 1) + '…');

const TAB_GAP = 1;
const TAB_PADDING = 1;

export function TabBar({ tab, width, keyFound }: { tab: Tab; keyFound: boolean; width: number }) {
  const version = `v${VERSION}`;
  const status = keyFound ? '✓ Phantom key found' : 'Sign in before launch';
  const tabsWidth = TABS.reduce((sum, t) => sum + TAB_NAMES[t].length + 2 * TAB_PADDING, 0) + TAB_GAP * (TABS.length - 1);
  const available = width - tabsWidth - 6;
  return (
    <Box flexDirection="column" flexShrink={0} width={width}>
      <Box>
        <Text>{'  '}</Text>
        {TABS.map((t, k) => (
          <Text key={t}>
            {t === tab ? (
              <Text bold color="onAccent" backgroundColor="accent">{` ${TAB_NAMES[t]} `}</Text>
            ) : (
              <Text color="muted">{` ${TAB_NAMES[t]} `}</Text>
            )}
            {k < TABS.length - 1 ? ' '.repeat(TAB_GAP) : ''}
          </Text>
        ))}
        <Box flexGrow={1} justifyContent="flex-end" paddingRight={2}>
          {tab === 'agent' && available >= status.length + version.length + 3 ? (
            <Text bold={keyFound} color={keyFound ? 'accent' : 'muted'}>{status + '   '}</Text>
          ) : null}
          {available >= version.length ? <Text color="accentDim">{version}</Text> : null}
        </Box>
      </Box>
      <Text color="accentDeep">{'  ' + '─'.repeat(Math.max(2, width - 4))}</Text>
    </Box>
  );
}

export function Rule({ width, label, indent = 2 }: { width: number; label?: string; indent?: number }) {
  const margin = ' '.repeat(indent);
  if (!label) return <Text color="accentDeep">{margin + '─'.repeat(Math.max(2, width - 2 * indent))}</Text>;
  const title = label.toUpperCase();
  return (
    <Text>
      {margin}
      <Text color="accent">▌</Text>
      <Text bold color="accent">{` ${title}`}</Text>{' '}
      <Text color="accentDeep">{'─'.repeat(Math.max(2, width - 2 * indent - title.length - 3))}</Text>
    </Text>
  );
}

const CHART_TONE_COLOR: Record<ChartTone, Role> = {
  standard: 'accent',
  frontier: 'accentBright',
  axis: 'muted',
  plain: 'text',
};

export function ChartBlock({ chart }: { chart: ChartLine[] }) {
  return (
    <Box flexDirection="column" flexShrink={0}>
      {chart.map((line, row) => (
        <Text key={row}>
          {line.map((run, k) => (
            <Text key={k} color={CHART_TONE_COLOR[run.tone]}>
              {run.text}
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  );
}

export function KeyLine({ hints, width, status }: { hints: string; width: number; status?: { text: string; tone?: Role } | null }) {
  const statusText = status ? cut(status.text, Math.min(36, Math.floor(width * 0.4))) : '';
  const statusRoom = statusText ? statusText.length + 2 : 0;
  const hintsWidth = Math.max(0, width - 4 - statusRoom);
  const shortcuts = hints.split('  ');
  while (shortcuts.length > 1 && shortcuts.join('   ').length > hintsWidth) shortcuts.pop();
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Rule width={width} />
      <Box paddingX={2} justifyContent="space-between">
        <KeyHints text={cut(shortcuts.join('  '), hintsWidth)} />
        {statusText ? (
          <Text bold color={status?.tone ?? 'good'} wrap="truncate">
            {statusText}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}

export type Column<T> = { head: string; cell: (row: T) => string; color?: (row: T) => Role | undefined; right?: boolean };

function fitWidths(natural: number[], width: number): number[] {
  const widths = [...natural];
  const total = () => widths.reduce((sum, w) => sum + w, 0) + 2 * (widths.length - 1);
  while (total() > width) {
    const widest = widths.indexOf(Math.max(...widths));
    if (widths[widest] <= 4) break;
    widths[widest]--;
  }
  return widths;
}

export function windowAround<T>(items: T[], at: number, height: number): { shown: T[]; above: number; below: number } {
  if (items.length <= height) return { shown: items, above: 0, below: 0 };
  const room = Math.max(1, height - 1);
  const top = Math.max(0, Math.min(at - Math.floor(room / 2), items.length - room));
  return { shown: items.slice(top, top + room), above: top, below: items.length - top - room };
}

export function Table<T>({ columns, rows, keyOf, focused, width, height = Infinity }: { columns: Column<T>[]; rows: T[]; keyOf: (row: T) => string; focused: string | null; width: number; height?: number }) {
  const widths = fitWidths(
    columns.map((c) => Math.max(c.head.length, ...rows.map((r) => c.cell(r).length))),
    width - 6,
  );
  const line = (cells: string[]) => cells.map((text, k) => (columns[k].right ? cut(text, widths[k]).padStart(widths[k]) : cut(text, widths[k]).padEnd(widths[k])));
  const window = windowAround(rows, Math.max(0, rows.findIndex((r) => keyOf(r) === focused)), Math.max(2, height - 1));
  return (
    <Box flexDirection="column">
      <Text bold color="accentDim">
        {'    ' + line(columns.map((c) => c.head.toUpperCase())).join('  ')}
      </Text>
      {window.shown.map((row) => {
        const on = keyOf(row) === focused;
        const cells = line(columns.map((c) => c.cell(row)));
        return (
          <Text key={keyOf(row)} backgroundColor={on ? 'selected' : undefined}>
            <Text bold color="accent">
              {on ? '  ▸ ' : '    '}
            </Text>
            {cells.map((text, k) => (
              <Text key={columns[k].head} bold={on && !columns[k].color?.(row)} color={columns[k].color?.(row)}>
                {text + (k < cells.length - 1 ? '  ' : '')}
              </Text>
            ))}
            {' '.repeat(Math.max(0, width - 6 - cells.join('  ').length))}
          </Text>
        );
      })}
      {window.above + window.below ? <Text color="muted">{`    … ${window.above + window.below} more`}</Text> : null}
    </Box>
  );
}

export function FilterLine({ text, focused, placeholder }: { text: string; focused: boolean; placeholder: string }) {
  return (
    <Text>
      {'  '}
      <Text color={focused ? 'accent' : 'muted'}>/ </Text>
      {text ? <Text bold>{text}</Text> : <Text color="muted">{placeholder}</Text>}
      {focused ? <Text color="accent">▏</Text> : null}
    </Text>
  );
}

export function Dropdown({
  options,
  chosen,
  filter,
  problems,
  loading,
  height,
  placeholder = 'type to filter, or account:model',
  emptyText = 'no match: enter uses what you typed, as account:model',
}: {
  options: Option[];
  chosen: string | null;
  filter: string;
  problems: string[];
  loading: boolean;
  height: number;
  placeholder?: string;
  emptyText?: string;
}) {
  const colorsOn = useColorsOn();
  const index = Math.max(0, options.findIndex((o) => o.value === chosen));
  const top = Math.max(0, Math.min(index - height + 1, options.length - height));
  const shown = options.slice(top, top + height);
  const labelWidth = Math.max(0, ...shown.map((o) => o.label.length)) + 2;
  return (
    <Box
      flexDirection="column"
      backgroundColor="surface"
      borderStyle={LEFT_BAR}
      borderLeft
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderColor="accent"
      marginLeft={2}
      marginRight={2}
      paddingX={1}
    >
      <Box>
        <Text color="accent">› </Text>
        {filter ? <Text bold>{filter}</Text> : <Text color="muted">{placeholder}</Text>}
        <Text color="accent">▏</Text>
      </Box>
      {loading ? <Text color="muted">Reading each account's models…</Text> : null}
      {shown.map((o) => {
        const isChosen = o.value === chosen;
        const price = modelInputPrice(o);
        return (
          <Box key={o.value} backgroundColor={isChosen ? 'raised' : undefined}>
            <Text bold={isChosen} inverse={isChosen && !colorsOn} wrap="truncate">
              {o.label.padEnd(labelWidth)}
              <Text color={isChosen ? undefined : 'muted'}>{o.hint ?? ''}</Text>
              {price !== undefined && !o.phantomAi ? <Text color="muted">{` · ~$${price}/1M input`}</Text> : null}
            </Text>
          </Box>
        );
      })}
      {options.length > top + height ? <Text color="muted">… {options.length - top - height} more</Text> : null}
      {!options.length && filter ? <Text color="muted">{emptyText}</Text> : null}
      {problems.map((p) => (
        <Text key={p} color="warn">
          {p}
        </Text>
      ))}
    </Box>
  );
}

export type ButtonSpec = { value: string; label: string; disabled?: boolean };

export function Buttons({ buttons, focused }: { buttons: ButtonSpec[]; focused: string | null }) {
  const colorsOn = useColorsOn();
  return (
    <Box flexShrink={0} gap={3}>
      {buttons.map((b) => {
        const on = b.value === focused;
        if (on) {
          return (
            <Text key={b.value} bold color="onAccent" backgroundColor="accent" inverse={!colorsOn}>
              {`[ ${b.label} ]`}
            </Text>
          );
        }
        return (
          <Text key={b.value} color={b.disabled ? 'muted' : 'text'}>
            <Text color="line">[ </Text>
            {b.label}
            <Text color="line"> ]</Text>
          </Text>
        );
      })}
    </Box>
  );
}

export function TextBox({ label, text, masked }: { label: string; text: string; masked: boolean }) {
  return (
    <Text>
      <Text bold>{label} </Text>
      <Text>{masked ? '•'.repeat(Math.min(text.length, 48)) : text}</Text>
      <Text color="accent">▎</Text>
    </Text>
  );
}

export function Notice({ title, color, children }: { title: string; color?: Role; children: ReactNode }) {
  return (
    <Box
      flexDirection="column"
      backgroundColor="surface"
      borderStyle={LEFT_BAR}
      borderLeft
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderColor={color ?? 'accent'}
      marginX={2}
      paddingX={1}
    >
      <Text bold color={color}>
        {title}
      </Text>
      {children}
    </Box>
  );
}
