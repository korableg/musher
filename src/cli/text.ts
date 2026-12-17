/**
 * Things drawn as text in the journal, the forms and the commands: markdown, a framed block, name → value lines, the
 * home directory as `~`; the words for a run's state, a dry run's badge; the size to draw at.
 */

import { homedir } from 'node:os';
import { fit, padded, paint, width, wrap, type Style } from './ansi.ts';

/** The width drawn at where the output has none (a pipe, a test's stream). */
export const DEFAULT_COLUMNS = 100;

/** The height taken where the output has none. */
const DEFAULT_ROWS = 24;

/** The width to draw at on `out`: the terminal's, else `DEFAULT_COLUMNS`. */
export function columnsOf(out: { columns?: number }): number {
  return out.columns || DEFAULT_COLUMNS;
}

/** The height of `out`: the terminal's, else 24 rows. */
export function rowsOf(out: { rows?: number }): number {
  return out.rows || DEFAULT_ROWS;
}

// a code block's fence: ``` or ~~~ (3 or more), then its info string (the language) on an opening one
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Markdown for a terminal: a `#` heading bold and underlined, the deeper ones bold; list bullets (`•`), **bold**,
 * `code`; a fenced code block's lines as code (cyan, no markup inside), its fences left out but an opening one's info
 * string (dim, a line of its own: nothing on the line goes unseen); the rest (tables too) as written. A line that
 * opens with backticks and has another one after them (a code span, `` ```npm ci``` first ``) opens no block: a
 * backtick fence's info string has none.
 */
export function markdownLines(text: string): string[] {
  const lines: string[] = [];
  let fence: string | null = null; // the open code block's fence; null outside one
  for (const line of text.split('\n')) {
    const found = FENCE.exec(line);
    const mark = found?.[1] ?? '';
    const info = (found?.[2] ?? '').trim();
    if (fence !== null) {
      // closed by a fence of its character, at least as long, with nothing after it
      if (mark[0] === fence[0] && mark.length >= fence.length && !info) fence = null;
      else lines.push(code(line));
    } else if (mark && !(mark[0] === '`' && info.includes('`'))) {
      fence = mark;
      if (info) lines.push(paint(info, 'dim'));
    } else {
      lines.push(markdownLine(line));
    }
  }
  return lines;
}

/** One line of markdown outside a code block. */
function markdownLine(line: string): string {
  const heading = /^(#{1,6})\s+(.*)$/.exec(line);
  if (heading) {
    const title = inline(heading[2] ?? '');
    return heading[1] === '#' ? paint(title, 'bold', 'underline') : paint(title, 'bold');
  }
  const bullet = /^(\s*)[-*]\s+(.*)$/.exec(line);
  if (bullet) return `${bullet[1]}• ${inline(bullet[2] ?? '')}`;
  return inline(line);
}

/** A code block's line: cyan after its indent (kept as the indent of its wrapped rows), as written. */
function code(line: string): string {
  const indent = /^\s*/.exec(line)?.[0] ?? '';
  return indent + paint(line.slice(indent.length), 'cyan');
}

function inline(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, (_, bold: string) => paint(bold, 'bold'))
    .replace(/`([^`]+)`/g, (_, code: string) => paint(code, 'cyan'));
}

/** One part of a panel: its title (null: none) on the rule above it, its lines, its colour (the title's, if not the
 * frame's). */
export interface Section {
  title: string | null;
  body: readonly string[];
  color: Style;
}

/**
 * Blocks of text in one rectangle, a dotted rule between them carrying the next one's title (`├┄ MR ┄┄┄┤`): a rule
 * on top with the first title, a bar on each side, a rule at the bottom, as wide as the widest line (at most
 * `columns - 1`: a row that fills the terminal would wrap on its own). A line wider than that is wrapped here, at a
 * space where one fits — so the panel keeps the width it had when it was printed; a list item's rows (`• `, `1. `)
 * go on under its text, not under its marker. The frame takes the first section's colour; a section of another
 * colour (a warning, a danger) has its title in it. The perimeter is a light line with round corners (`╭─╮ │ ╰─╯`),
 * the rules inside the lightest, dotted (`┄`). A section with neither title nor lines is left out.
 */
export function panel(sections: readonly Section[], columns: number): string[] {
  const parts = sections.filter((section) => section.title || section.body.length);
  if (!parts.length) return [];
  const frame = parts[0]?.color ?? 'cyan';
  const most = Math.max(columns - 1, 12);
  const names = parts.map((section) => (section.title === null ? null : fit(section.title, most - 6)));
  const heads = names.map((name) => (name === null ? 1 : width(`╭─ ${Bun.stripANSI(name)} `)));
  const wide = Math.min(
    most,
    Math.max(
      ...heads.map((head) => head + 2),
      ...parts.flatMap((section) => section.body.map((line) => width(line) + 4)),
    ),
  );
  /** The rule over the `i`th section: the frame's top or a rule inside, with the section's title. */
  const ruleOver = (i: number, color: Style): string => {
    const [left, line, right] = i === 0 ? ['╭', '─', '╮'] : ['├', '┄', '┤'];
    const name = names[i] ?? null;
    if (name === null) return paint(`${left}${line.repeat(wide - 2)}${right}`, frame);
    const title = paint(name, ...(color === frame ? ['bold' as const] : ['bold' as const, color]));
    const rest = line.repeat(Math.max(wide - (heads[i] ?? 0) - 1, 1));
    return `${paint(`${left}${line}`, frame)} ${title} ${paint(`${rest}${right}`, frame)}`;
  };
  const bar = paint('│', frame);
  const rows: string[] = [];
  parts.forEach((section, i) => {
    rows.push(ruleOver(i, section.color));
    for (const row of section.body.flatMap((line) => itemRows(line, wide - 4)))
      rows.push(`${bar} ${padded(row, wide - 4)} ${bar}`);
  });
  rows.push(paint(`╰${'─'.repeat(wide - 2)}╯`, frame));
  return rows;
}

// a list item's start: its indent and its marker (`  • `, `1. `)
const ITEM = /^\s*(?:•|\d+\.)\s+/;

/** A line as rows `columns` wide (`wrap`); a list item's rows after its first start under its text. */
function itemRows(line: string, columns: number): string[] {
  const item = ITEM.exec(line)?.[0];
  if (item === undefined || width(line) <= columns || width(item) >= columns) return wrap(line, columns);
  const hang = ' '.repeat(width(item));
  const [first = '', ...rest] = wrap(line.slice(item.length), columns - hang.length);
  return [item + first, ...rest.map((row) => hang + row)];
}

/** One block in a rectangle (`panel` of one section). */
export function framed(title: string | null, body: readonly string[], color: Style, columns: number): string[] {
  return panel([{ title, body: title || body.length ? body : [''], color }], columns); // an empty block still a frame
}

const RU_PLURALS = new Intl.PluralRules('ru');

export function plural(n: number, one: string, few: string, many: string): string {
  const form = RU_PLURALS.select(n);
  return form === 'one' ? one : form === 'few' ? few : many;
}

export function duration(seconds: number): string {
  const s = Math.floor(seconds);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

/**
 * A run's state in words, the same wherever the CLI says it: the terminal's title and notifications (`terminal.ts`),
 * `status`'s list and one run's summary, `prune`'s table (`commands.ts`). The place goes after them: `упал · write`,
 * `упал на write`, `остановлен на plan_gate`.
 */
export const STATE_WORDS = {
  waiting: 'ждёт ответа',
  failed: 'упал',
  interrupted: 'прерван',
  done: 'готово',
  stopped: 'остановлен', // done, stopped by the developer
} as const;

/** A dry run's mark where a view names the mode (the status line's first segment, the splash's passport). */
export function dryRunBadge(): string {
  return paint('dry-run', 'bold', 'yellow');
}

/**
 * Name → value lines, the names dim and padded to the widest, after `indent`; never cut: links and paths stay whole
 * (and clickable) at any width. A value of several lines goes on under its first, at the value's column.
 */
export function fields(values: Readonly<Record<string, string>>, indent: string): string[] {
  const widest = Math.max(0, ...Object.keys(values).map((name) => width(name)));
  const under = ' '.repeat(width(indent) + widest + 2);
  return Object.entries(values).flatMap(([name, value]) => {
    const [first = '', ...rest] = value.split('\n');
    const head = `${paint(`${indent}${padded(name, widest)}  `, 'dim')}${first}`;
    return [head, ...rest.map((line) => (line ? under + line : ''))];
  });
}

/** A size as `512 Б`, `123 КБ`, `1.2 МБ`. */
export function bytes(size: number): string {
  if (size < 1024) return `${size} Б`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} КБ`;
  return `${(size / 1024 / 1024).toFixed(1)} МБ`;
}

/**
 * `~` for the home directory wherever a path in `text` starts with it: a path (`~/git/x`) or a word of a command
 * (`cat ~/x`, `--dir=~/x`); `/home/xy` stays whole under a home of `/home/x`.
 */
export function home(text: string): string {
  const dir = homedir();
  if (dir.length < 2) return text; // none, or `/`: every path would start with it
  const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // after the start, a space, a quote, `=`, `:`, `(` or `[`; before the end, `/` or a character that ends a word
  return text.replace(new RegExp(`(?<![^\\s'"=:(\\[])${escaped}(?![^/\\s'"):;,\\]])`, 'g'), '~');
}
