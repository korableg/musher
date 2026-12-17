/**
 * Terminal styles as ANSI SGR codes (no dependency): `paint("x", "bold", "cyan")`, off when colors are off; and the
 * control sequences the views write themselves — the reset, the cursor shown or hidden and moved, synchronized output,
 * the screen and a line cleared —, named once (`screen.ts`, `ui.tsx`, the splash).
 */

/** Every SGR style and colour off. */
export const RESET = '\x1b[0m';
export const SHOW_CURSOR = '\x1b[?25h';
export const HIDE_CURSOR = '\x1b[?25l';
/** Synchronized output (mode 2026): the terminal shows what is written between the two at once. */
export const SYNC_BEGIN = '\x1b[?2026h';
export const SYNC_END = '\x1b[?2026l';
export const CURSOR_HOME = '\x1b[H';
/** The cursor home, the screen cleared from there. */
export const CLEAR_SCREEN = `${CURSOR_HOME}\x1b[J`;
/** The cursor's line cleared: whole, up to the cursor, from the cursor on. */
export const CLEAR_LINE = '\x1b[2K';
export const CLEAR_LINE_LEFT = '\x1b[1K';
export const CLEAR_LINE_RIGHT = '\x1b[K';

/** The cursor to a cell, its row and column counted from 0. */
export function cursorAt(row: number, column: number): string {
  return `\x1b[${row + 1};${column + 1}H`;
}

const CODES = {
  bold: [1, 22],
  dim: [2, 22],
  italic: [3, 23],
  underline: [4, 24],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  blue: [34, 39],
  magenta: [35, 39],
  cyan: [36, 39],
  gray: [90, 39],
  brightRed: [91, 39],
  brightCyan: [96, 39],
  brightMagenta: [95, 39],
} as const;

export type Style = keyof typeof CODES;

let enabled = true;

/** Colors on or off for everything painted from now on (off: `--jsonl`, NO_COLOR, not a terminal). */
export function setColors(on: boolean): void {
  enabled = on;
}

export function paint(text: string, ...styles: Style[]): string {
  if (!enabled || !text) return text;
  return styles.reduce((out, style) => `\x1b[${CODES[style][0]}m${out}\x1b[${CODES[style][1]}m`, text);
}

/** Columns the text takes on a terminal: a wide character (CJK, emoji) counts two, its ANSI sequences none. */
export function width(text: string): number {
  return Bun.stringWidth(text);
}

/** `text` followed by spaces up to `columns` of width (a wider one stays as it is). */
export function padded(text: string, columns: number): string {
  return text + ' '.repeat(Math.max(columns - width(text), 0));
}

const SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * The text's characters as the terminal draws them, a grapheme each: `👍🏽`, `🇷🇺`, a ZWJ family and a letter with its
 * accent are one. A CRLF is split in two (`\r`, `\n`): the line editing and the rows look for `\n`.
 */
export function graphemes(text: string): string[] {
  const out: string[] = [];
  for (const { segment } of SEGMENTER.segment(text)) {
    if (segment === '\r\n') out.push('\r', '\n');
    else out.push(segment);
  }
  return out;
}

/** A left-aligned rule with a title: `── title ─────`. */
export function rule(title: string, columns: number): string {
  const head = title ? `── ${title} ` : '';
  return (
    paint('── ', 'gray') +
    (title ? `${paint(title, 'bold')} ` : '') +
    paint('─'.repeat(Math.max(columns - width(head), 3)), 'gray')
  );
}

// SGR codes that end others: 0 all, 22 bold/dim, 23 italic, 24 underline, 39 the colour
const ENDS: Record<string, (open: number) => boolean> = {
  '0': () => true,
  '22': (open) => open === 1 || open === 2,
  '23': (open) => open === 3,
  '24': (open) => open === 4,
  '39': (open) => (open >= 30 && open <= 37) || (open >= 90 && open <= 97),
};

// an escape sequence that takes no column: CSI (colours, cursor moves) or OSC (titles, hyperlinks: ended by BEL or ST)
const SEQUENCE = /(\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))/;

interface Unit {
  text: string;
  char: boolean;
  size: number; // columns it takes (a sequence: none)
  active: readonly string[]; // the SGR styles open at this unit
}

/** The text as units: each character (a grapheme) and each escape sequence, with the styles open at it. */
function unitsOf(text: string): Unit[] {
  let active: string[] = [];
  const units: Unit[] = [];
  for (const [i, part] of text.split(SEQUENCE).entries()) {
    if (i % 2 === 0) {
      for (const char of graphemes(part)) units.push({ text: char, char: true, size: width(char), active });
      continue;
    }
    const code = /^\x1b\[(\d*)m$/.exec(part)?.[1];
    if (code !== undefined) {
      const ends = ENDS[code || '0'];
      active = ends ? active.filter((open) => !ends(Number(/\d+/.exec(open)?.[0]))) : [...active, part];
    }
    units.push({ text: part, char: false, size: 0, active });
  }
  return units;
}

/** A row's units as text: the styles still open at its end closed. */
function rowText(taken: readonly Unit[]): string {
  const end = taken.at(-1)?.active ?? [];
  return taken.map((u) => u.text).join('') + (end.length ? RESET : '');
}

/** `rest` opened by the styles that `row` left open. */
function reopened(row: readonly Unit[], rest: readonly Unit[]): Unit[] {
  const open = row.at(-1)?.active ?? [];
  return [...open.map((code) => ({ text: code, char: false, size: 0, active: open })), ...rest];
}

/**
 * Rows at most `columns` wide (`Bun.wrapAnsi`): broken at a space where one fits (a word longer than a row is cut),
 * styles and links closed at a row's end and opened again at the next one's start. A line that fits stays as it is; one
 * that is broken keeps its leading whitespace as a hanging indent on every row (a nested bullet stays nested) and loses
 * the spaces at the breaks. An indent that leaves no column for the text is dropped, as `Bun.wrapAnsi` does.
 */
export function wrap(text: string, columns: number): string[] {
  if (columns < 1 || width(text) <= columns) return [text];
  const indent = /^\s*/.exec(text)?.[0] ?? '';
  const room = columns - width(indent);
  if (room < 1) return Bun.wrapAnsi(text, columns, { hard: true }).split('\n');
  return Bun.wrapAnsi(text.slice(indent.length), room, { hard: true })
    .split('\n')
    .map((row) => indent + row);
}

/**
 * Rows at most `columns` wide, cut wherever the width runs out (no word kept whole, no space dropped): every line of
 * the text starts a row, an empty line is a row too (a `\n` at the end gives an empty last one). A wide character that
 * doesn't fit what is left of a row starts the next one. Styles are closed at a row's end and opened again at the next
 * one's start. Unlike a wrap done by whoever draws the text, this tells where its last character stands.
 */
export function hardRows(text: string, columns: number): string[] {
  const out: string[] = [];
  const most = Math.max(columns, 1);
  let row: Unit[] = [];
  let used = 0;
  const next = (rest: readonly Unit[]) => {
    out.push(rowText(row));
    row = reopened(row, rest);
    used = rest.reduce((n, u) => n + u.size, 0);
  };
  for (const unit of unitsOf(text)) {
    if (unit.char && unit.text === '\n') next([]);
    else if (unit.char && used > 0 && used + unit.size > most) next([unit]);
    else {
      row.push(unit);
      used += unit.size;
    }
  }
  next([]);
  return out;
}

/** At most `columns` wide, cut with `…` (only for one-line bars; the journal never cuts). */
export function fit(text: string, columns: number): string {
  if (width(text) <= columns) return text;
  let out = '';
  let shown = 0;
  for (const unit of unitsOf(text)) {
    if (unit.char) {
      if (shown + unit.size > columns - 1) return `${out}…${enabled ? RESET : ''}`;
      shown += unit.size;
    }
    out += unit.text;
  }
  return out;
}
