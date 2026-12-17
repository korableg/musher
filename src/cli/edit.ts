/**
 * The text being typed and the cursor in it — what every input of the terminal edits: ←/→ by a character,
 * Option+←/→ (Option+B/F, Ctrl+←/→) by a word, Home/End and Cmd+←/→ (Ctrl+A/E) to the line's ends, ↑/↓ between the
 * lines of a multiline text; Backspace and Delete take a character on either side of the cursor, Option+Backspace
 * (Ctrl+Backspace, Ctrl+W) the word before it, Option+Delete (Option+D) the word after it, Cmd+Backspace (Ctrl+U) the
 * line up to it, Cmd+Delete (Ctrl+K) the line from it; typed and pasted text goes in at the cursor. The keys are what
 * a terminal sends for them: the macOS ones through Orca (xterm.js) are Option+Backspace `\x1b\x7f`, Cmd+Backspace
 * `\x15`, Cmd+Delete `\x0b`, Ctrl+Backspace `\x17`, Option+D `\x1bd`.
 */

import type { Key } from 'ink';
import { graphemes } from './ansi.ts';

/** The text and the cursor: an index into its graphemes (what the terminal shows as one character: `👍🏽`, `é`). */
export interface Edit {
  readonly text: string;
  readonly at: number;
}

/** `text` with the cursor at its end. */
export function editing(text: string): Edit {
  return { text, at: graphemes(text).length };
}

/** The text up to the cursor: where the terminal's cursor goes. */
export function beforeCursor(e: Edit): string {
  return graphemes(e.text).slice(0, e.at).join('');
}

/** `typed` put in at the cursor, which ends up after it (a typed accent or skin tone joins the character before it). */
export function insert(e: Edit, typed: string): Edit {
  const chars = graphemes(e.text);
  const before = chars.slice(0, e.at).join('') + typed;
  return { text: before + chars.slice(e.at).join(''), at: graphemes(before).length };
}

/**
 * The edit a key makes, or null when it isn't an editing key (Enter, Esc, the shell's keys are their callers').
 * `multiline`: ↑/↓ move between lines.
 */
export function keyEdit(e: Edit, input: string, key: Key, multiline = false): Edit | null {
  const chars = graphemes(e.text);
  const move = (at: number): Edit => ({ text: e.text, at: Math.max(0, Math.min(at, chars.length)) });
  const range = deletion(chars, e.at, input, key);
  if (range !== null) return range.from === range.to ? e : { text: without(chars, range), at: range.from };
  if ((key.meta || key.ctrl) && key.leftArrow) return move(wordStart(chars, e.at));
  if ((key.meta || key.ctrl) && key.rightArrow) return move(wordEnd(chars, e.at));
  if (key.meta && input === 'b') return move(wordStart(chars, e.at));
  if (key.meta && input === 'f') return move(wordEnd(chars, e.at));
  if (key.leftArrow) return move(e.at - 1);
  if (key.rightArrow) return move(e.at + 1);
  if (key.home || (key.ctrl && input === 'a')) return move(lineStart(chars, e.at));
  if (key.end || (key.ctrl && input === 'e')) return move(lineEnd(chars, e.at));
  if (multiline && (key.upArrow || key.downArrow)) return move(verticalMove(chars, e.at, key.upArrow ? -1 : 1));
  return null;
}

/** A stretch of the text, in graphemes: `[from, to)`. */
interface Range {
  from: number;
  to: number;
}

/**
 * What a deleting key takes out, or null when the key doesn't delete: the word before the cursor (Option+Backspace,
 * Ctrl+W), the line up to it (Ctrl+U), the line from it (Ctrl+K), the word after it (Option+Delete, Option+D), a
 * character on either side (Backspace, Delete). An empty range — nothing there to take. The meta and ctrl variants are
 * looked at first: they come as Backspace and Delete with a modifier.
 */
export function deletion(chars: readonly string[], at: number, input: string, key: Key): Range | null {
  if ((key.backspace && key.meta) || (key.ctrl && input === 'w')) return { from: wordStart(chars, at), to: at };
  if (key.ctrl && input === 'u') return { from: lineStart(chars, at), to: at };
  if (key.ctrl && input === 'k') return { from: at, to: lineEnd(chars, at) };
  if ((key.delete && key.meta) || (key.meta && input === 'd')) return { from: at, to: wordEnd(chars, at) };
  if (key.backspace) return { from: Math.max(at - 1, 0), to: at };
  if (key.delete) return { from: at, to: Math.min(at + 1, chars.length) };
  return null;
}

/** The text without the range. */
function without(chars: readonly string[], range: Range): string {
  return [...chars.slice(0, range.from), ...chars.slice(range.to)].join('');
}

function lineStart(chars: readonly string[], at: number): number {
  let i = at;
  while (i > 0 && chars[i - 1] !== '\n') i--;
  return i;
}

function lineEnd(chars: readonly string[], at: number): number {
  let i = at;
  while (i < chars.length && chars[i] !== '\n') i++;
  return i;
}

/** The same column in the line above or below (its end when shorter); the first or last line stays put. */
function verticalMove(chars: readonly string[], at: number, by: -1 | 1): number {
  const start = lineStart(chars, at);
  const column = at - start;
  if (by < 0) {
    if (start === 0) return at;
    const above = lineStart(chars, start - 1);
    return Math.min(above + column, start - 1);
  }
  const end = lineEnd(chars, at);
  if (end === chars.length) return at;
  return Math.min(end + 1 + column, lineEnd(chars, end + 1));
}

const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);

function wordStart(chars: readonly string[], at: number): number {
  let i = at;
  while (i > 0 && !isWord(chars[i - 1])) i--;
  while (i > 0 && isWord(chars[i - 1])) i--;
  return i;
}

function wordEnd(chars: readonly string[], at: number): number {
  let i = at;
  while (i < chars.length && !isWord(chars[i])) i++;
  while (i < chars.length && isWord(chars[i])) i++;
  return i;
}
