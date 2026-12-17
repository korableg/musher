/**
 * Typing with attachments (`cli/compose.ts`): masks the cursor never enters, files dragged into the terminal, what
 * Ctrl+V attaches; and the clipboard readers (`cli/clipboard.ts`) on recorded commands — osascript can't run here.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'bun:test';
import type { Key } from 'ink';
import { setColors } from '../src/cli/ansi.ts';
import { linuxClipboard, MAC_SCRIPT, macClipboard, type Run } from '../src/cli/clipboard.ts';
import {
  Attacher,
  composeKey,
  droppedPaths,
  expanded,
  insertApart,
  isBigPaste,
  pasteMask,
  pasteToken,
  shown,
} from '../src/cli/compose.ts';
import { editing } from '../src/cli/edit.ts';
import { tokenOf } from '../src/core/attachments.ts';
import { fakeClipboard, FakeDesk } from './fake_desk.ts';
import { png, tempDir } from './toy.ts';

setColors(false);

const key = (over: Partial<Key>): Key =>
  ({
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    pageDown: false,
    pageUp: false,
    home: false,
    end: false,
    return: false,
    escape: false,
    ctrl: false,
    shift: false,
    tab: false,
    backspace: false,
    delete: false,
    meta: false,
    super: false,
    hyper: false,
    capsLock: false,
    numLock: false,
    ...over,
  }) as Key;

describe('big pastes in the text', () => {
  const find = () => undefined;
  const pastes = new Map([[1, 'a\nb\nc']]);
  const text = `x${pasteToken(1)}y`;

  test('3+ lines or over 500 characters are big; the mask says how much', () => {
    expect([isBigPaste('a'), isBigPaste('a\nb'), isBigPaste('a\nb\n'), isBigPaste('a\nb\nc')]).toEqual([
      false,
      false,
      false,
      true,
    ]);
    expect([isBigPaste('x'.repeat(500)), isBigPaste('x'.repeat(501))]).toEqual([false, true]);
    expect(pasteMask(1, 'a\n'.repeat(42))).toBe('[вставка #1: 42 строки]');
    expect(pasteMask(2, 'x'.repeat(612))).toBe('[вставка #2: 612 символов]');
    expect(pasteMask(3, 'x\n'.repeat(21))).toBe('[вставка #3: 21 строка]');
  });

  test('shown as a mask, expanded in full; an unknown token stays as it is', () => {
    expect(shown(editing(text), find, pastes)).toEqual({
      painted: 'x[вставка #1: 3 строки]y',
      before: 'x[вставка #1: 3 строки]y',
    });
    expect(expanded(text, pastes)).toBe('xa\nb\ncy');
    expect(expanded(text, new Map())).toBe(text);
    expect(shown(editing(text), find).painted).toBe(text);
  });

  test('←/→ jump over the mask; Backspace and Delete take it whole, with no attachment to forget', () => {
    const end = editing(text);
    const left = composeKey({ text, at: text.length - 1 }, '', key({ leftArrow: true }), false, find, pastes);
    expect(left?.edit.at).toBe(1);
    expect(composeKey({ text, at: 1 }, '', key({ rightArrow: true }), false, find, pastes)?.edit.at).toBe(
      text.length - 1,
    );
    expect(composeKey({ text, at: text.length - 1 }, '', key({ backspace: true }), false, find, pastes)).toEqual({
      edit: { text: 'xy', at: 1 },
      removed: [],
    });
    expect(composeKey({ text, at: 1 }, '', key({ delete: true }), false, find, pastes)).toEqual({
      edit: { text: 'xy', at: 1 },
      removed: [],
    });
    const word = composeKey(
      { text, at: text.length - 1 },
      '',
      key({ backspace: true, meta: true }),
      false,
      find,
      pastes,
    );
    expect(word).toEqual({ edit: { text: 'xy', at: 1 }, removed: [] }); // `строки` reaches into the mask: all of it goes
    expect(composeKey(end, '', key({ backspace: true, meta: true }), false, find, pastes)?.edit).toEqual({
      text: `x${pasteToken(1)}`,
      at: text.length - 1,
    });
  });
});

describe('masks in the text', () => {
  const desk = new FakeDesk();
  const shot = desk.attach({ bytes: png(1, 1), name: 'shot.png' });
  const log = desk.attach({ path: '/x/build.log' });
  const find = (id: string) => desk.attachment(id);
  const text = `ab${tokenOf(shot.id)}c${tokenOf(log.id)}`;

  test('shown masked; the cursor where the shown text has it', () => {
    expect(shown(editing(text), find)).toEqual({
      painted: 'ab[image #1]c[file: build.log]',
      before: 'ab[image #1]c[file: build.log]',
    });
    expect(shown({ text, at: 2 + tokenOf(shot.id).length }, find).before).toBe('ab[image #1]');
  });

  test('←/→ jump over a mask; Backspace and Delete take it whole, its id given', () => {
    const end = editing(text);
    const left = composeKey(end, '', key({ leftArrow: true }), false, find)?.edit;
    expect(left?.at).toBe(3 + tokenOf(shot.id).length); // before the file's token, after `c`
    const before = composeKey(left ?? end, '', key({ leftArrow: true }), false, find)?.edit;
    const over = composeKey(before ?? end, '', key({ leftArrow: true }), false, find)?.edit;
    expect([before?.at, over?.at]).toEqual([2 + tokenOf(shot.id).length, 2]);
    expect(composeKey(over ?? end, '', key({ rightArrow: true }), false, find)?.edit.at).toBe(before?.at);

    expect(composeKey(end, '', key({ backspace: true }), false, find)).toEqual({
      edit: { text: `ab${tokenOf(shot.id)}c`, at: 3 + tokenOf(shot.id).length },
      removed: [log.id],
    });
    expect(composeKey(over ?? end, '', key({ delete: true }), false, find)).toEqual({
      edit: { text: `abc${tokenOf(log.id)}`, at: 2 },
      removed: [shot.id],
    });
    expect(composeKey(before ?? end, '', key({ backspace: true }), false, find)?.removed).toEqual([shot.id]);
    expect(composeKey({ text, at: 1 }, '', key({ backspace: true }), false, find)).toEqual({
      edit: { text: text.slice(1), at: 0 },
      removed: [],
    });
    expect(composeKey(end, 'x', key({}), false, find)).toBeNull(); // not an editing key: typed
  });

  test("Home/End and a word's move never stop inside a mask", () => {
    const home = composeKey(editing(text), '', key({ home: true }), false, find)?.edit;
    expect(home?.at).toBe(0);
    const word = composeKey({ text, at: 2 }, '', key({ meta: true, rightArrow: true }), false, find)?.edit;
    expect(word?.at).toBe(2 + tokenOf(shot.id).length); // the word `image` ends inside the mask: past it
  });

  test('a key that deletes a word or a line takes a mask it reaches whole, and reports its token', () => {
    const end = editing(text);
    const word = composeKey(end, '', key({ backspace: true, meta: true }), false, find); // `log]` of the file's mask
    expect(word).toEqual({
      edit: { text: `ab${tokenOf(shot.id)}c`, at: 3 + tokenOf(shot.id).length },
      removed: [log.id],
    });

    const line = composeKey(end, 'u', key({ ctrl: true }), false, find);
    expect(line).toEqual({ edit: { text: '', at: 0 }, removed: [shot.id, log.id] });

    const after = composeKey({ text, at: 2 }, '', key({ delete: true, meta: true }), false, find); // `image` ends inside
    expect(after).toEqual({ edit: { text: `abc${tokenOf(log.id)}`, at: 2 }, removed: [shot.id] });

    const rest = composeKey({ text, at: 3 + tokenOf(shot.id).length }, 'k', key({ ctrl: true }), false, find);
    expect(rest).toEqual({
      edit: { text: `ab${tokenOf(shot.id)}c`, at: 3 + tokenOf(shot.id).length },
      removed: [log.id],
    });

    expect(composeKey(editing('ab cd'), 'w', key({ ctrl: true }), false, find)).toEqual({
      edit: { text: 'ab ', at: 3 },
      removed: [],
    });
  });

  test('tokens put in apart from the text around them', () => {
    expect(insertApart({ text: 'ab', at: 2 }, 'T').text).toBe('ab T ');
    expect(insertApart({ text: 'a b', at: 2 }, 'T').text).toBe('a T b');
    expect(insertApart(editing(''), 'T')).toEqual({ text: 'T ', at: 2 });
  });
});

describe('files dragged into the terminal', () => {
  const dir = tempDir('musher-drop-');
  mkdirSync(join(dir, 'My Shots'));
  writeFileSync(join(dir, 'My Shots', 'a b.png'), png(1, 1));
  writeFileSync(join(dir, "it's.log"), 'x');

  test('a paste of nothing but paths of files: escaped, quoted, several, file:// URLs', () => {
    const shot = join(dir, 'My Shots', 'a b.png');
    const log = join(dir, "it's.log");
    expect(droppedPaths(shot.replaceAll(' ', '\\ '))).toEqual([shot]);
    expect(droppedPaths(`'${shot}' ${log.replace("'", "\\'")}\n`)).toEqual([shot, log]);
    expect(droppedPaths(`"${shot}"`)).toEqual([shot]);
    expect(droppedPaths(pathToFileURL(shot).href)).toEqual([shot]);
  });

  test('anything else is text: words, a missing file, a directory, an open quote', () => {
    expect(droppedPaths(`look at ${join(dir, "it's.log").replace("'", "\\'")}`)).toBeNull();
    expect(droppedPaths(join(dir, 'nope.png'))).toBeNull();
    expect(droppedPaths(join(dir, 'My Shots').replaceAll(' ', '\\ '))).toBeNull();
    expect(droppedPaths(`'${dir}`)).toBeNull();
    expect(droppedPaths('  ')).toBeNull();
  });
});

describe('the attacher', () => {
  test('Ctrl+V: an image, files, text as a paste (a path in it a file), nothing, a failure — each said in the log', async () => {
    const dir = tempDir('musher-attacher-');
    writeFileSync(join(dir, 'copied.png'), png(1, 1));
    const desk = new FakeDesk();
    const printed: string[] = [];
    const attacher = new Attacher(
      desk,
      fakeClipboard(
        { kind: 'image', png: png(652, 408) },
        { kind: 'files', paths: ['/x/a.pdf', '/x/broken.bin'] },
        { kind: 'text', text: 'plain words' },
        { kind: 'text', text: join(dir, 'copied.png') },
        null,
        new Error('osascript: not allowed'),
      ),
      (lines) => printed.push(...lines),
    );

    const got = [];
    for (let i = 0; i < 6; i++) got.push(await attacher.fromClipboard());

    expect(got).toEqual([
      { text: tokenOf('att-00000001'), attached: true },
      { text: tokenOf('att-00000002'), attached: true }, // the broken one left out
      { text: 'plain words', attached: false },
      { text: tokenOf('att-00000003'), attached: true },
      { text: '', attached: false },
      { text: '', attached: false },
    ]);
    expect(printed).toEqual([
      '📎 clipboard.png — картинка 652×408, 1 КБ',
      '📎 a.pdf — файл, 1 КБ',
      '📎 вложение: broken.bin не читается',
      '📎 copied.png — картинка 652×408, 1 КБ',
      '📎 в буфере обмена ничего нет',
      '📎 буфер обмена: osascript: not allowed',
    ]);
    attacher.forget(['att-00000001']);
    expect(desk.forgotten).toEqual(['att-00000001']);
  });
});

describe('the clipboard readers', () => {
  /** Answers commands by their first words; records them. */
  function commands(answers: Record<string, { code: number; stdout?: string | Buffer; write?: Buffer }>): {
    run: Run;
    argv: string[][];
  } {
    const argv: string[][] = [];
    const run: Run = async (cmd) => {
      argv.push([...cmd]);
      const answer = Object.entries(answers).find(([head]) => cmd.join(' ').startsWith(head))?.[1] ?? { code: 127 };
      if (answer.write) writeFileSync(cmd.at(-1) ?? '', answer.write); // osascript writes the PNG where it is told
      const stdout =
        typeof answer.stdout === 'string' ? Buffer.from(answer.stdout) : (answer.stdout ?? Buffer.alloc(0));
      return { code: answer.code, stdout, stderr: answer.code ? 'denied' : '' };
    };
    return { run, argv };
  }

  test('macOS: one osascript run of the JXA script; files, an image (the PNG it wrote), text, nothing; a failure rejects', async () => {
    const image = commands({ osascript: { code: 0, stdout: '{"kind":"image"}\n', write: png(3, 4) } });
    expect(await macClipboard(image.run).read()).toEqual({ kind: 'image', png: png(3, 4) });
    expect(image.argv[0]?.slice(0, 4)).toEqual(['osascript', '-l', 'JavaScript', '-e']);
    expect(image.argv[0]?.[4]).toBe(MAC_SCRIPT);

    const files = commands({ osascript: { code: 0, stdout: '{"kind":"files","paths":["/a b.png"]}' } });
    expect(await macClipboard(files.run).read()).toEqual({ kind: 'files', paths: ['/a b.png'] });
    expect(
      await macClipboard(commands({ osascript: { code: 0, stdout: '{"kind":"text","text":"hi"}' } }).run).read(),
    ).toEqual({ kind: 'text', text: 'hi' });
    expect(await macClipboard(commands({ osascript: { code: 0, stdout: 'null\n' } }).run).read()).toBeNull();
    await expect(macClipboard(commands({ osascript: { code: 1 } }).run).read()).rejects.toThrow('osascript: denied');
  });

  test('Linux: wl-paste, else xclip; files from a uri-list, a PNG, text; neither installed rejects', async () => {
    const wayland = commands({
      'wl-paste --list-types': { code: 0, stdout: 'text/uri-list\ntext/plain\n' },
      'wl-paste --no-newline --type text/uri-list': { code: 0, stdout: 'file:///tmp/a%20b.png\r\nhttps://x\n' },
    });
    expect(await linuxClipboard(wayland.run).read()).toEqual({ kind: 'files', paths: ['/tmp/a b.png'] });

    const x11 = commands({
      'wl-paste --list-types': { code: 1 }, // no Wayland
      'xclip -selection clipboard -t TARGETS': { code: 0, stdout: 'TARGETS\nimage/png\n' },
      'xclip -selection clipboard -t image/png': { code: 0, stdout: png(1, 2) },
    });
    expect(await linuxClipboard(x11.run).read()).toEqual({ kind: 'image', png: png(1, 2) });

    const text = commands({
      'wl-paste --list-types': { code: 0, stdout: 'UTF8_STRING\n' },
      'wl-paste --no-newline --type UTF8_STRING': { code: 0, stdout: 'привет' },
    });
    expect(await linuxClipboard(text.run).read()).toEqual({ kind: 'text', text: 'привет' });
    await expect(linuxClipboard(commands({}).run).read()).rejects.toThrow(/wl-paste .* xclip/);
  });
});
