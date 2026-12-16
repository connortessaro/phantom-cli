// docs: Phantom's colours in the settings workspace and the setup wizard, and the Text and Box every screen draws with. The colours are the website's own (web/app/globals.css), each named by the job it does: the dark ground the whole window is painted with, the lighter surface of cards and field strips, the raised colour of a focused field, the green-tinted ground of the focused row, lines, text, muted text, the green accent (only for focus and the active tab or step) and the dark text on it, good (each ✓), warning (only for something a tier depends on, and changes not saved), bad, the Frontier tier, and runnable commands. Text and Box take those names in place of colours. A Text that is not inside another Text gets the text colour, so words stay light on the dark ground in a light terminal too; one inside another takes its parent's colour, as in Ink. A border gets the window's ground behind it, because Ink paints a Box's background inside its border only. With colours off (NO_COLOR, or a terminal without colour) none is drawn: muted text and lines are dim instead, and the ground is the terminal's own
import { createContext, useContext, type ComponentProps } from 'react';
import { Box as InkBox, Text as InkText } from 'ink';

export type Role = 'background' | 'surface' | 'raised' | 'selected' | 'line' | 'text' | 'muted' | 'accent' | 'onAccent' | 'good' | 'warn' | 'bad' | 'frontier' | 'command';

const PHANTOM_COLORS: Record<Role, string> = {
  background: '#111216',
  surface: '#1a1b20',
  raised: '#33343c',
  selected: '#1c2a25',
  line: '#5f616b',
  text: '#ededf0',
  muted: '#8e909a',
  accent: '#3ee6a8',
  onAccent: '#08080a',
  good: '#5ac992',
  warn: '#e0b450',
  bad: '#ff7266',
  frontier: '#b2b3bb',
  command: '#6fd8ff',
};

const DIM_WITHOUT_COLORS: Role[] = ['muted', 'line'];

export const ColorsOn = createContext(true);
const InsideText = createContext(false);

export const useColorsOn = () => useContext(ColorsOn);

function useColorOf(): (role: Role | undefined) => string | undefined {
  const colorsOn = useContext(ColorsOn);
  return (role) => (colorsOn && role ? PHANTOM_COLORS[role] : undefined);
}

type TextProps = Omit<ComponentProps<typeof InkText>, 'color' | 'backgroundColor' | 'dimColor'> & { color?: Role; backgroundColor?: Role };

export function Text({ color, backgroundColor, ...rest }: TextProps) {
  const colorsOn = useContext(ColorsOn);
  const insideText = useContext(InsideText);
  const colorOf = useColorOf();
  const role = color ?? (insideText ? undefined : 'text');
  return (
    <InsideText.Provider value={true}>
      <InkText {...rest} color={colorOf(role)} backgroundColor={colorOf(backgroundColor)} dimColor={!colorsOn && role !== undefined && DIM_WITHOUT_COLORS.includes(role)} />
    </InsideText.Provider>
  );
}

type BoxProps = Omit<ComponentProps<typeof InkBox>, 'backgroundColor' | 'borderColor' | 'borderDimColor' | 'borderBackgroundColor'> & { backgroundColor?: Role; borderColor?: Role };

export function Box({ backgroundColor, borderColor, ...rest }: BoxProps) {
  const colorsOn = useContext(ColorsOn);
  const colorOf = useColorOf();
  const bordered = rest.borderStyle !== undefined;
  return (
    <InkBox
      {...rest}
      backgroundColor={colorOf(backgroundColor)}
      borderColor={colorOf(borderColor)}
      borderBackgroundColor={bordered ? colorOf('background') : undefined}
      borderDimColor={!colorsOn && borderColor !== undefined && DIM_WITHOUT_COLORS.includes(borderColor)}
    />
  );
}
