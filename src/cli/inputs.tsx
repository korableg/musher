/** @jsxRuntime automatic @jsxImportSource react — whatever tsconfig the runner finds (a scenario's, the cwd's) */

/**
 * What the terminal's inputs are made of: the line editor (`LineEdit`) over a text with attachments and big pastes
 * in it (`useComposer`, `compose.ts`), the text drawn in rows of its own making and the terminal's cursor where the
 * developer types (`typedRows`, `useTypingCursor`), the bottom rule that names the keys (`keyRule`: the keys are
 * parts, `Клавиша — действие`, in priority order, `keys.ts`'s — as many as fit, never wrapped), and the contexts the
 * shell provides — the engine's attachments (`Attaching`) and where a form's question puts its keys (`Keys`).
 */

import { Box, Text, useCursor, useInput, usePaste, useStdout, type DOMElement, type Key } from 'ink';
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from 'react';
import { tokenIds, type FindAttachment } from '../core/attachments.ts';
import { fit, hardRows, paint, width } from './ansi.ts';
import {
  composeKey,
  expanded,
  insertApart,
  isBigPaste,
  pasteToken,
  shown,
  type Attacher,
  type Pasted,
} from './compose.ts';
import { editing, insert } from './edit.ts';
import { PASTE_KEY } from './keys.ts';
import { columnsOf } from './text.ts';

/**
 * Where a form's question puts its keys (parts in priority order): the shell's bottom rule, under the status line — the
 * bottom area keeps its height between a form and the agents' work, so the status line stays put. Without the shell, a
 * row of their own.
 */
export const Keys = createContext<((keys: readonly string[] | null) => void) | null>(null);

/**
 * The inputs' attachments (`compose.ts`): Ctrl+V, dropped files, the masks; null — tokens are text, nothing is attached
 * (a view without an engine, the components' tests).
 */
export const Attaching = createContext<Attacher | null>(null);

const UNSEEN = '\u0000'; // joins the parts for the effect's dependency: no key has it

/**
 * The question's keys (parts in priority order) to the bottom rule; false when there is none to take them (they go in
 * a row then). Followed by their text, not by the array: a new one every render would hand them over every render.
 */
export function useKeys(keys: readonly string[]): boolean {
  const show = useContext(Keys);
  const joined = keys.join(UNSEEN);
  useEffect(() => {
    show?.(joined ? joined.split(UNSEEN) : []);
  }, [show, joined]);
  useEffect(() => () => show?.(null), [show]);
  return show !== null;
}

/** The bottom rule with keys in it: `── Ctrl+T — написать агентам · Esc — пауза ─────` (as many keys as fit). */
export function keyRule(keys: readonly string[], columns: number, lead = ''): string {
  const shown = fitKeys(keys, Math.max(columns - width(lead) - 5, 0)); // "── " and " ─" at least
  const head = shown || lead ? `${paint('── ', 'gray')}${lead}${paint(shown, 'dim')} ` : '';
  return fit(head + paint('─'.repeat(Math.max(columns - width(head), 0)), 'gray'), columns); // a long lead: cut
}

/** The keys in a row, joined as the rule joins them: `Ctrl+S — да · другая клавиша — нет`. */
export function joinKeys(keys: readonly string[]): string {
  return keys.join(' · ');
}

/**
 * As many of the keys as fit in `room` columns, in their order, ` · …` after them when any is left out; not even the
 * first with it: the keys cut with `…` — the rule never wraps.
 */
export function fitKeys(keys: readonly string[], room: number): string {
  if (room < 1) return '';
  const all = joinKeys(keys);
  if (width(all) <= room) return all;
  for (let n = keys.length - 1; n > 0; n--) {
    const line = joinKeys([...keys.slice(0, n), '…']);
    if (width(line) <= room) return line;
  }
  return fit(all, room);
}

/** The keys as a row of their own (no shell to take them), dim, as many as fit. */
export function KeysRow({ keys, indent = '' }: { keys: readonly string[]; indent?: string }): ReactElement {
  const columns = useColumns();
  return (
    <Text dimColor>
      {indent}
      {fitKeys(keys, columns - width(indent) - 1)}
    </Text>
  );
}

/**
 * A line editor: typing and paste at the cursor, the cursor keys of `edit.ts`, attachments and big pastes
 * (`useComposer`: Ctrl+V, a file dropped, masks); Enter submits, Shift+Enter (Option+Enter) starts a new line, a
 * pasted newline stays one — or, `multiline`, Enter starts a new line and Ctrl+D (Esc Enter) submits. What is
 * submitted has every paste token expanded to the text pasted. `paste`: a paste that opened the editor, put in as one.
 * The text is cut into rows by columns (`typedRows`), as the cursor is placed.
 */
export function LineEdit({
  label,
  initial,
  paste,
  multiline,
  onCancel,
  onSubmit,
}: {
  label: string;
  initial: string;
  paste?: string;
  multiline?: boolean;
  onCancel?: () => void;
  onSubmit: (text: string) => void;
}): ReactElement {
  const text = useComposer(initial);
  const [escaped, setEscaped] = useState(false);
  const submit = () => onSubmit(text.expanded());
  usePaste(text.paste);
  useEffect(() => {
    if (paste !== undefined) text.paste(paste);
  }, []);
  useInput((input, key) => {
    if (key.ctrl && input === 'c') return; // the shell's
    if (key.ctrl && input === 'd' && multiline) return submit();
    if (key.ctrl && input === PASTE_KEY) return text.clipboard();
    if (key.escape && onCancel) {
      text.drop();
      return onCancel();
    }
    if (key.escape) return setEscaped(true);
    if (key.return) {
      const newline = key.meta || key.shift || (multiline && !escaped);
      setEscaped(false);
      return newline ? text.insert('\n') : submit();
    }
    setEscaped(false);
    text.key(input, key, input && !key.ctrl && !key.meta ? input.replace(/\r\n?/g, '\n') : '');
  });
  const columns = useColumns();
  const at = useTypingCursor(true, label + text.shown.before);
  return (
    <Box ref={at} flexDirection="column">
      <Rows rows={typedRows(label + text.shown.painted, columns)} />
    </Box>
  );
}

const NOTHING: FindAttachment = () => undefined;

/**
 * The text being typed with attachments and big pastes in it (`compose.ts`): the keys over masks, a paste (files
 * dropped: attached; 3+ lines or over 500 characters: a mask, its text kept here — `expanded` gives the text with
 * every paste in full), Ctrl+V (`clipboard`). A token taken out — Backspace on its mask, the text dropped (`drop`) —
 * forgets its attachment; ↑/↓ move between the lines of a text.
 */
export function useComposer(initial: string) {
  const attacher = useContext(Attaching);
  const find = attacher?.find ?? NOTHING;
  const [edit, setEdit] = useState(() => editing(initial));
  const dropped = useRef<string[]>([]); // the tokens taken out, their attachments forgotten after the render
  useEffect(() => {
    if (dropped.current.length) attacher?.forget(dropped.current.splice(0));
  });
  const pastes = useRef(new Map<number, string>()); // the text of each paste token, by its number
  const pasted = useRef(0);
  const put = (what: Pasted) => {
    if (what.attached) return setEdit((e) => insertApart(e, what.text));
    const text = what.text.replace(/\r\n?/g, '\n');
    if (!isBigPaste(text)) return setEdit((e) => insert(e, text));
    const n = ++pasted.current;
    pastes.current.set(n, text);
    setEdit((e) => insert(e, pasteToken(n)));
  };
  const forgetPastes = () => {
    pastes.current.clear();
    pasted.current = 0;
  };
  return {
    edit,
    attacher,
    shown: shown(edit, find, pastes.current),
    /** The text with every paste in full: what is sent. */
    expanded: () => expanded(edit.text, pastes.current),
    /** A key: its edit, else `typed` put in at the cursor. */
    key: (input: string, key: Key, typed: string) =>
      setEdit((e) => {
        const done = composeKey(e, input, key, true, find, pastes.current);
        if (done === null) return insert(e, typed);
        dropped.current.push(...done.removed);
        return done.edit;
      }),
    insert: (typed: string) => setEdit((e) => insert(e, typed)),
    paste: (pasted: string) => put(attacher ? attacher.fromPaste(pasted) : { text: pasted, attached: false }),
    clipboard: () => void attacher?.fromClipboard().then(put),
    /** A new text: nothing forgotten (what was sent is the run's). */
    reset: () => {
      forgetPastes();
      setEdit(editing(''));
    },
    /** The text dropped unsent: its attachments forgotten. */
    drop: () => {
      forgetPastes();
      setEdit((e) => {
        dropped.current.push(...tokenIds(e.text));
        return editing('');
      });
    },
  };
}

/** The terminal's width. */
export function useColumns(): number {
  const { stdout } = useStdout();
  return columnsOf(stdout as NodeJS.WriteStream);
}

/**
 * The text in rows by columns, each one short of the terminal's (a wide character that doesn't fit what is left of a
 * row starts the next one): whatever stands at a row's end, a space too, stays on it, and the cursor after its last
 * character always has a column to stand in. The editors draw these rows as they are (`Rows`) and place the cursor by
 * the same rows (`cursorIn`): nobody else wraps the text.
 */
export function typedRows(text: string, columns: number): string[] {
  return hardRows(text, Math.max(columns - 1, 1));
}

/** The rows, a line each: a row of nothing but spaces (or nothing) keeps its height. */
export function Rows({ rows }: { rows: readonly string[] }): ReactElement {
  return (
    <>
      {rows.map((row, i) => (
        <Text key={i} wrap="truncate-end">
          {width(row) === 0 ? ' ' : row}
        </Text>
      ))}
    </>
  );
}

/** Where the cursor stands after `typed`, from the top left of the rows it is drawn in. */
export function cursorIn(typed: string, columns: number): { x: number; y: number } {
  const rows = typedRows(typed, columns);
  return { x: width(rows.at(-1) ?? ''), y: rows.length - 1 };
}

/**
 * The terminal's own cursor where the developer types — at the end of `typed` (the text up to the cursor, in the rows
 * of `typedRows`) in the element the ref is put on — and hidden when nothing is typed (`active` false): no cursor
 * left blinking under the frame.
 */
export function useTypingCursor(active: boolean, typed: string): RefObject<DOMElement | null> {
  const ref = useRef<DOMElement>(null);
  const { setCursorPosition } = useCursor();
  const columns = useColumns();
  const [, relayout] = useReducer((n: number) => n + 1, 0);
  const place = () => {
    if (!active || ref.current === null) return undefined;
    const at = cursorIn(typed, columns);
    return { x: at.x, y: topOf(ref.current) + at.y };
  };
  const shown = place();
  setCursorPosition(shown);
  // a render reads the layout of the one before: the first frame has none, and the area may have moved since (a row
  // more of text, the floor) — Ink's layout of this frame is there by the layout effect: once more when it differs
  useLayoutEffect(() => {
    const now = place();
    if (now?.x !== shown?.x || now?.y !== shown?.y) relayout();
  });
  return ref;
}

/** The element's row in Ink's output. */
function topOf(node: DOMElement | undefined): number {
  let top = 0;
  for (let at = node; at !== undefined; at = at.parentNode) top += at.yogaNode?.getComputedTop() ?? 0;
  return top;
}
