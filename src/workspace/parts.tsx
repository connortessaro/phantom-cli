// docs: The parts the settings workspace and the setup wizard draw with: the tab bar ("phantom settings", the five tabs with the active one in the accent colour and underlined, and the CLI's version on the right, dropping the title and version when narrow), a rule with an optional heading, the key line at the bottom (a rule, then each key bold with its word muted), a table with a muted header that cuts long cells with …, marks the focused row with ▸ on a green-tinted ground and shows only the rows around it when the window is short, a one-line filter, a dropdown whose chosen option is shaded across its width (with, over a Phantom AI model list, the scope bar of workspace/scope.mts: its names with the active one filled in the accent colour, and a line saying what it shows), buttons drawn as [ label ] (only the focused one filled with the accent colour), the text field (dots only for a key) and a boxed notice, drawn with a thin border of eighth blocks that hug its content. They only draw; keys go to step.mts. Colours come from colors.tsx
// Ported from ramp-public/ramp-cli (MIT, see cli/THIRD_PARTY_NOTICES.md): KeyHints from src/ramp_cli/router_ui/widgets.py, the thin border from src/ramp_cli/router_ui/border.py
import type { ReactNode } from 'react';
import { VERSION } from '../core/version.mts';
import { Box, Text, useColorsOn, type Role } from './colors.tsx';
import type { Option } from './data.mts';
import type { ScopeBar } from './scope.mts';
import { TABS, type Tab } from './step.mts';

const TAB_NAMES: Record<Tab, string> = { home: 'Home', accounts: 'Accounts', routing: 'Routing', agents: 'Agents', usage: 'Usage' };

export const THIN_BORDER = { topLeft: ' ', top: '▁', topRight: ' ', left: '▕', right: '▏', bottomLeft: ' ', bottom: '▔', bottomRight: ' ' };

const KEY_NAMES = new Set(['←→', '↑↓', '↑', '↓', '↵', 'esc', 'r', 'tab', 'shift+tab', 'ctrl+s', 'ctrl+c', '1-4', 'l', '/']);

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
            <Text bold>{key}</Text>
            <Text color="muted">{hint.slice(key.length) + gap}</Text>
          </Text>
        );
      })}
    </Text>
  );
}

export const cut = (text: string, width: number) => (text.length <= width ? text : width <= 1 ? '…'.slice(0, width) : text.slice(0, width - 1) + '…');

const TITLE = 'phantom settings';
const TAB_GAP = 3;

export function TabBar({ tab, focused, width }: { tab: Tab; focused: boolean; width: number }) {
  const colorsOn = useColorsOn();
  const names = TABS.map((t) => TAB_NAMES[t]);
  const tabsWidth = names.reduce((sum, name) => sum + name.length, 0) + TAB_GAP * (names.length - 1);
  const version = `v${VERSION}`;
  const titled = 2 + TITLE.length + TAB_GAP + tabsWidth + 2 + version.length <= width;
  const lead = titled ? 2 + TITLE.length + TAB_GAP : 2;
  const start = lead + names.slice(0, TABS.indexOf(tab)).reduce((sum, name) => sum + name.length + TAB_GAP, 0);
  return (
    <Box flexDirection="column" width={width}>
      <Box>
        <Text>{'  '}</Text>
        {titled ? <Text bold>{TITLE + ' '.repeat(TAB_GAP)}</Text> : null}
        {TABS.map((t, k) => (
          <Text key={t}>
            <Text bold={t === tab} color={t === tab ? 'accent' : 'muted'} backgroundColor={t === tab && focused ? 'selected' : undefined} inverse={t === tab && focused && !colorsOn}>
              {names[k]}
            </Text>
            {k < TABS.length - 1 ? ' '.repeat(TAB_GAP) : ''}
          </Text>
        ))}
        <Box flexGrow={1} justifyContent="flex-end" paddingRight={2}>
          {titled ? <Text color="muted">{version}</Text> : null}
        </Box>
      </Box>
      <Text>
        {' '.repeat(start)}
        <Text color="accent">{'━'.repeat(TAB_NAMES[tab].length)}</Text>
      </Text>
    </Box>
  );
}

export function Rule({ width, label }: { width: number; label?: string }) {
  if (!label) return <Text color="line">{'  ' + '─'.repeat(Math.max(2, width - 4))}</Text>;
  return (
    <Text>
      {'  '}
      <Text bold color="muted">
        {label}
      </Text>{' '}
      <Text color="line">{'─'.repeat(Math.max(2, width - label.length - 5))}</Text>
    </Text>
  );
}

export function KeyLine({ hints, width }: { hints: string; width: number }) {
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Rule width={width} />
      <Box paddingLeft={2}>
        <KeyHints text={cut(hints, Math.max(0, width - 4))} />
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
      <Text bold color="muted">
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

export function Dropdown({ options, chosen, filter, problems, loading, height, scope }: { options: Option[]; chosen: string | null; filter: string; problems: string[]; loading: boolean; height: number; scope?: ScopeBar }) {
  const colorsOn = useColorsOn();
  const index = Math.max(0, options.findIndex((o) => o.value === chosen));
  const top = Math.max(0, Math.min(index - height + 1, options.length - height));
  const shown = options.slice(top, top + height);
  const labelWidth = Math.max(0, ...shown.map((o) => o.label.length)) + 2;
  return (
    <Box flexDirection="column" borderStyle={THIN_BORDER} borderColor="accent" marginLeft={4} paddingX={1}>
      {scope ? (
        <>
          <Box gap={1}>
            {scope.names.map((name) =>
              name === scope.active ? (
                <Text key={name} bold color="onAccent" backgroundColor="accent" inverse={!colorsOn}>
                  {` ${name} `}
                </Text>
              ) : (
                <Text key={name} color="muted">
                  {` ${name} `}
                </Text>
              ),
            )}
          </Box>
          <Text color="muted" wrap="truncate">
            {scope.note}
          </Text>
        </>
      ) : null}
      <Box>
        <Text color="accent">› </Text>
        {filter ? <Text bold>{filter}</Text> : <Text color="muted">type to filter, or account:model</Text>}
        <Text color="accent">▏</Text>
      </Box>
      {loading ? <Text color="muted">Reading each account's models…</Text> : null}
      {shown.map((o) => {
        const isChosen = o.value === chosen;
        return (
          <Box key={o.value} backgroundColor={isChosen ? 'raised' : undefined}>
            <Text bold={isChosen} inverse={isChosen && !colorsOn}>
              {o.label.padEnd(labelWidth)}
              <Text color={isChosen ? undefined : 'muted'}>{o.hint ?? ''}</Text>
            </Text>
          </Box>
        );
      })}
      {options.length > top + height ? <Text color="muted">… {options.length - top - height} more</Text> : null}
      {!options.length && filter ? <Text color="muted">no match: enter uses what you typed, as account:model</Text> : null}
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
    <Box flexDirection="column" borderStyle={THIN_BORDER} borderColor={color ?? 'line'} paddingX={1}>
      <Text bold color={color}>
        {title}
      </Text>
      {children}
    </Box>
  );
}
