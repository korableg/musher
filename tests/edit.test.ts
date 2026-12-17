import { describe, expect, test } from 'bun:test';
import type { Key } from 'ink';
import { beforeCursor, editing, insert, keyEdit, type Edit } from '../src/cli/edit.ts';

const NO: Key = {
  upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, pageDown: false, pageUp: false, home: false, end: false,
  return: false, escape: false, ctrl: false, shift: false, tab: false, backspace: false, delete: false, meta: false, super: false, hyper: false,
} as Key; // prettier-ignore
const press = (e: Edit, keys: Partial<Key>, input = '') => keyEdit(e, input, { ...NO, ...keys }, true);

describe('the text being typed', () => {
  test('characters, not UTF-16 units: an emoji is one step', () => {
    const e = press(editing('a😀b'), { leftArrow: true });
    expect(e && beforeCursor(e)).toBe('a😀');
    expect(e && press(e, { backspace: true })).toEqual({ text: 'ab', at: 1 });
  });

  test('Delete takes the character after the cursor; Backspace at the start does nothing', () => {
    expect(press({ text: 'abc', at: 1 }, { delete: true })).toEqual({ text: 'ac', at: 1 });
    expect(press({ text: 'abc', at: 0 }, { backspace: true })).toEqual({ text: 'abc', at: 0 });
  });

  test('words: Option+←/→ (and Option+B/F)', () => {
    const e = { text: 'one two-three', at: 13 };
    expect(press(e, { meta: true, leftArrow: true })?.at).toBe(8);
    expect(press({ ...e, at: 8 }, { meta: true }, 'b')?.at).toBe(4);
    expect(press({ ...e, at: 0 }, { meta: true }, 'f')?.at).toBe(3);
  });

  test('words: Ctrl+←/→ move by a word too', () => {
    const e = { text: 'one two-three', at: 13 };
    expect(press(e, { ctrl: true, leftArrow: true })?.at).toBe(8);
    expect(press({ ...e, at: 0 }, { ctrl: true, rightArrow: true })?.at).toBe(3);
  });

  test('Option+Backspace (and Ctrl+W, Ctrl+Backspace) take the word before the cursor', () => {
    const e = { text: 'one two-three', at: 13 };
    expect(press(e, { backspace: true, meta: true })).toEqual({ text: 'one two-', at: 8 });
    expect(press(e, { ctrl: true }, 'w')).toEqual({ text: 'one two-', at: 8 });
    expect(press({ text: 'one two', at: 7 }, { backspace: true, meta: true })).toEqual({ text: 'one ', at: 4 });
    expect(press({ text: 'one', at: 0 }, { backspace: true, meta: true })).toEqual({ text: 'one', at: 0 });
  });

  test('Option+Delete and Option+D take the word after the cursor', () => {
    const e = { text: 'one two-three', at: 4 };
    expect(press(e, { delete: true, meta: true })).toEqual({ text: 'one -three', at: 4 });
    expect(press(e, { meta: true }, 'd')).toEqual({ text: 'one -three', at: 4 });
    expect(press({ text: 'one', at: 3 }, { delete: true, meta: true })).toEqual({ text: 'one', at: 3 });
  });

  test('Cmd+Backspace (Ctrl+U) takes the line up to the cursor, Cmd+Delete (Ctrl+K) from it — the line, not the text', () => {
    const e = { text: 'abc\ndefg\nhi', at: 7 };
    expect(press(e, { ctrl: true }, 'u')).toEqual({ text: 'abc\ng\nhi', at: 4 });
    expect(press(e, { ctrl: true }, 'k')).toEqual({ text: 'abc\ndef\nhi', at: 7 });
    expect(press({ ...e, at: 4 }, { ctrl: true }, 'u')).toEqual({ ...e, at: 4 });
    expect(press({ ...e, at: 8 }, { ctrl: true }, 'k')).toEqual({ ...e, at: 8 });
  });

  test('Home/End and ↑/↓ stay within lines', () => {
    const e = { text: 'abcd\nxy\nlast', at: 3 };
    expect(press(e, { end: true })?.at).toBe(4);
    expect(press({ ...e, at: 6 }, { home: true })?.at).toBe(5);
    expect(press(e, { downArrow: true })?.at).toBe(7); // the shorter line's end
    expect(press({ ...e, at: 6 }, { upArrow: true })?.at).toBe(1);
    expect(press({ ...e, at: 1 }, { upArrow: true })?.at).toBe(1); // the first line stays
  });

  test("not an editing key: null (the caller's)", () => {
    expect(press(editing('a'), { return: true })).toBeNull();
    expect(insert({ text: 'ac', at: 1 }, 'b')).toEqual({ text: 'abc', at: 2 });
  });
});
