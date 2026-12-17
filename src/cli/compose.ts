/**
 * Text typed with attachments and big pastes in it — a message to the agents, a form's answer. The text keeps each
 * attachment's token (`[attachment:att-…]`: what the engine takes); the terminal shows its mask (`[image #1]`,
 * `[file: report.pdf]`, cyan), which the cursor never enters: ←/→ jump over it, Backspace and Delete (and every key
 * that deletes a word or a line over it) take it whole. The cursor's keys are `edit.ts`'s, on the text as shown.
 *
 * A big paste (3+ lines, or over 500 characters) isn't put in as it is: it is a paste token (`[paste:1]`) whose text is
 * kept by the input (`Pastes`, nothing the engine knows), shown as a cyan mask (`[вставка #1: 42 строки]`) the same
 * way; `expanded` gives the text back in full where the text is sent.
 *
 * Where attachments come from (`Attacher`): Ctrl+V reads the system clipboard (`clipboard.ts`) — files, an image, or
 * else text, put in as a paste; a paste that is nothing but paths of files (a file dragged into the terminal) attaches
 * them — they may be out of the agents' containers' reach. The engine keeps the files (`Engine.attach`); the log says
 * what was attached; a token taken out before the text is sent drops its attachment (`Engine.forget`).
 */

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Key } from 'ink';
import { masks, parts, tokenOf, type Attachment, type FindAttachment } from '../core/attachments.ts';
import { errorMessage } from '../core/errors.ts';
import { shellWords } from '../core/shell.ts';
import type { Engine } from '../engine/api.ts';
import type { AttachSource } from '../engine/attachments.ts';
import { graphemes, paint } from './ansi.ts';
import type { Clipboard } from './clipboard.ts';
import { deletion, insert, keyEdit, type Edit } from './edit.ts';
import { bytes, plural } from './text.ts';

/** The text of each big paste put in, by its number. */
type Pastes = ReadonlyMap<number, string>;

const NO_PASTES: Pastes = new Map();
const PASTE_TOKEN = /\[paste:(\d+)\]/g;
const BIG_LINES = 3;
const BIG_CHARS = 500;

export function pasteToken(n: number): string {
  return `[paste:${n}]`;
}

/** Whether a paste (its newlines `\n`) goes in as a mask: 3+ lines, or more than 500 characters. */
export function isBigPaste(text: string): boolean {
  return lineCount(text) >= BIG_LINES || (text.length > BIG_CHARS && graphemes(text).length > BIG_CHARS);
}

function lineCount(text: string): number {
  return text.replace(/\n$/, '').split('\n').length;
}

/** `[вставка #1: 42 строки]`, or `[вставка #2: 612 символов]` for a long line. */
export function pasteMask(n: number, text: string): string {
  const lines = lineCount(text);
  if (lines >= BIG_LINES) return `[вставка #${n}: ${lines} ${plural(lines, 'строка', 'строки', 'строк')}]`;
  const chars = graphemes(text).length;
  return `[вставка #${n}: ${chars} ${plural(chars, 'символ', 'символа', 'символов')}]`;
}

/** The text with its paste tokens (the ones `pastes` knows) replaced by what was pasted. */
export function expanded(text: string, pastes: Pastes): string {
  return text.replace(PASTE_TOKEN, (token, n: string) => pastes.get(Number(n)) ?? token);
}

/**
 * A stretch of the text, in graphemes: as typed `[typedFrom, typedTo)`, as shown `[shownFrom, shownTo)`; a token's
 * `id`, else null.
 */
interface Span {
  typedFrom: number;
  typedTo: number;
  shownFrom: number;
  shownTo: number;
  id: string | null;
  paste: boolean; // the token is a paste's, not an attachment's
}

interface Model {
  plain: string; // as shown
  painted: string; // as shown, the masks cyan
  spans: Span[];
}

function modelOf(text: string, find: FindAttachment, pastes: Pastes): Model {
  const masked = masks(text, find);
  const spans: Span[] = [];
  let plain = '';
  let painted = '';
  let typedAt = 0;
  let shownAt = 0;
  const add = (typed: string, shown: string, id: string | null, paste = false) => {
    const typedTo = typedAt + graphemes(typed).length;
    const shownTo = shownAt + graphemes(shown).length;
    spans.push({ typedFrom: typedAt, typedTo, shownFrom: shownAt, shownTo, id, paste });
    plain += shown;
    painted += id === null ? shown : paint(shown, 'cyan');
    typedAt = typedTo;
    shownAt = shownTo;
  };
  for (const part of parts(text)) {
    if ('id' in part) {
      add(part.token, masked.get(part.id) ?? part.token, part.id);
      continue;
    }
    let rest = 0;
    for (const match of part.text.matchAll(PASTE_TOKEN)) {
      const pasted = pastes.get(Number(match[1]));
      if (pasted === undefined) continue;
      if (match.index > rest) add(part.text.slice(rest, match.index), part.text.slice(rest, match.index), null);
      add(match[0], pasteMask(Number(match[1]), pasted), match[1] ?? '', true);
      rest = match.index + match[0].length;
    }
    if (rest < part.text.length) add(part.text.slice(rest), part.text.slice(rest), null);
  }
  return { plain, painted, spans };
}

/** The cursor as shown. */
function toShown(model: Model, at: number): number {
  const span = model.spans.find((s) => at <= s.typedTo);
  if (span === undefined) return model.spans.at(-1)?.shownTo ?? 0;
  if (span.id !== null) return at <= span.typedFrom ? span.shownFrom : span.shownTo;
  return span.shownFrom + (at - span.typedFrom);
}

/** The cursor in the text from where it is shown: inside a mask, to its edge the cursor went toward (`toward`). */
function toText(model: Model, shown: number, toward: number): number {
  const span = model.spans.find((s) => shown <= s.shownTo);
  if (span === undefined) return model.spans.at(-1)?.typedTo ?? 0;
  if (span.id === null) return span.typedFrom + (shown - span.shownFrom);
  if (shown <= span.shownFrom) return span.typedFrom;
  return shown >= span.shownTo || toward > 0 ? span.typedTo : span.typedFrom;
}

/** The text as the terminal shows it — masks painted — and the shown text up to the cursor (where the cursor goes). */
export function shown(e: Edit, find: FindAttachment, pastes: Pastes = NO_PASTES): { painted: string; before: string } {
  const model = modelOf(e.text, find, pastes);
  return { painted: model.painted, before: graphemes(model.plain).slice(0, toShown(model, e.at)).join('') };
}

/**
 * A key's edit (`removed`: the ids of the attachment tokens it took out), or null when it isn't an editing key. A
 * deleting key takes out what it reaches on the text as shown, a mask it reaches even in part whole.
 */
export function composeKey(
  e: Edit,
  input: string,
  key: Key,
  multiline: boolean,
  find: FindAttachment,
  pastes: Pastes = NO_PASTES,
): { edit: Edit; removed: string[] } | null {
  const model = modelOf(e.text, find, pastes);
  const at = toShown(model, e.at);
  const range = deletion(graphemes(model.plain), at, input, key);
  if (range !== null) return deleted(e, model, range.from, range.to);
  const moved = keyEdit({ text: model.plain, at }, input, key, multiline);
  if (moved === null) return null;
  const toward = moved.at - at;
  return { edit: { text: e.text, at: toText(model, moved.at, toward) }, removed: [] };
}

/** The shown range `[from, to)` taken out of the text: every mask it touches, whole, and the attachments' ids. */
function deleted(e: Edit, model: Model, shownFrom: number, shownTo: number): { edit: Edit; removed: string[] } {
  if (shownFrom === shownTo) return { edit: e, removed: [] };
  const hit = model.spans.filter((s) => s.id !== null && s.shownFrom < shownTo && s.shownTo > shownFrom);
  const from = Math.min(shownFrom, ...hit.map((s) => s.shownFrom));
  const to = Math.max(shownTo, ...hit.map((s) => s.shownTo));
  const typedFrom = toText(model, from, 0); // both ends at a mask's edge or in plain text: no side to choose
  const typedTo = toText(model, to, 0);
  const chars = graphemes(e.text);
  return {
    edit: { text: [...chars.slice(0, typedFrom), ...chars.slice(typedTo)].join(''), at: typedFrom },
    removed: hit.flatMap((s) => (s.paste || s.id === null ? [] : [s.id])),
  };
}

/** `text` put in at the cursor, set apart from the text around it by spaces (tokens). */
export function insertApart(e: Edit, text: string): Edit {
  const chars = graphemes(e.text);
  const before = chars[e.at - 1];
  const after = chars[e.at];
  const lead = before === undefined || /\s/.test(before) ? '' : ' ';
  const trail = after === undefined || !/\s/.test(after) ? ' ' : '';
  return insert(e, `${lead}${text}${trail}`);
}

// --- where attachments come from ----------------------------------------------------------------------------------

/** What the inputs need of the engine for attachments. */
export type Desk = Pick<Engine, 'attach' | 'attachment' | 'forget'>;

/** What goes in at the cursor: the tokens of what was attached (`attached`), else text, as pasted; "" — nothing. */
export interface Pasted {
  text: string;
  attached: boolean;
}

/** The inputs' attachments: the engine's, the clipboard, the log for what was attached or why not. */
export class Attacher {
  constructor(
    private readonly desk: Desk,
    private readonly clipboard: Clipboard,
    private readonly print: (lines: readonly string[]) => void,
  ) {}

  readonly find: FindAttachment = (id) => this.desk.attachment(id);

  /** Ctrl+V: files attached, or the image (as PNG), or the clipboard's text as a paste. */
  async fromClipboard(): Promise<Pasted> {
    let content: Awaited<ReturnType<Clipboard['read']>>;
    try {
      content = await this.clipboard.read();
    } catch (error) {
      this.print([paint(`📎 буфер обмена: ${errorMessage(error)}`, 'yellow')]);
      return { text: '', attached: false };
    }
    if (content === null) {
      this.print([paint('📎 в буфере обмена ничего нет', 'dim')]);
      return { text: '', attached: false };
    }
    if (content.kind === 'image') return this.attached([{ bytes: content.png, name: 'clipboard.png' }]);
    if (content.kind === 'files') return this.attached(content.paths.map((path) => ({ path })));
    return this.fromPaste(content.text);
  }

  /** A paste: nothing but paths of files — they are attached; else the text as it is. */
  fromPaste(text: string): Pasted {
    const paths = droppedPaths(text);
    return paths === null ? { text, attached: false } : this.attached(paths.map((path) => ({ path })));
  }

  /** Attachments dropped with their tokens (taken out of the text, or the text dropped unsent). */
  forget(ids: readonly string[]): void {
    for (const id of ids) this.desk.forget(id);
  }

  private attached(sources: readonly AttachSource[]): Pasted {
    const tokens: string[] = [];
    for (const source of sources) {
      try {
        const attachment = this.desk.attach(source);
        tokens.push(tokenOf(attachment.id));
        this.print([paint(`📎 ${described(attachment)}`, 'dim')]);
      } catch (error) {
        this.print([paint(`📎 ${errorMessage(error)}`, 'yellow')]);
      }
    }
    return { text: tokens.join(' '), attached: tokens.length > 0 };
  }
}

/** `shot.png — картинка 652×408, 123 КБ`, `report.pdf — файл, 1.2 МБ`. */
function described(attachment: Attachment): string {
  const pixels =
    attachment.width !== null && attachment.height !== null ? ` ${attachment.width}×${attachment.height}` : '';
  const kind = attachment.kind === 'image' ? `картинка${pixels}` : 'файл';
  return `${attachment.name} — ${kind}, ${bytes(attachment.size)}`;
}

/**
 * The files a paste is made of — a terminal pastes a dragged file as its path: `\ `-escaped or quoted, several
 * separated by spaces, or `file://` URLs; null — the paste is text (a word that isn't a path, a path of no file).
 */
export function droppedPaths(text: string): string[] | null {
  const words = shellWords(text.trim());
  if (words === null || !words.length) return null;
  const paths = words.map((word) =>
    word.startsWith('file://') ? fromUrl(word) : word.startsWith('~/') ? join(homedir(), word.slice(2)) : word,
  );
  return paths.every((path): path is string => path !== null && isAbsolute(path) && isFile(path))
    ? (paths as string[])
    : null;
}

function fromUrl(url: string): string | null {
  try {
    return fileURLToPath(url);
  } catch {
    return null;
  }
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}
