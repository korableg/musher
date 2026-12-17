/** The terminal's components: the line editor, a form's prompt, the input line under the log, the shell. */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { render } from 'ink-testing-library';
import { hardRows, setColors } from '../src/cli/ansi.ts';
import { Attacher } from '../src/cli/compose.ts';
import { Dispatcher } from '../src/cli/dispatch.ts';
import { InputLine } from '../src/cli/input_line.tsx';
import { Attaching, cursorIn, fitKeys, keyRule, LineEdit } from '../src/cli/inputs.tsx';
import { PromptView } from '../src/cli/prompts.tsx';
import { gathered, Screen, type Prompt } from '../src/cli/screen.ts';
import { InkView, Shell } from '../src/cli/ui.tsx';
import { tokenOf } from '../src/core/attachments.ts';
import {
  AgentFinished,
  AgentStarted,
  AgentThinking,
  AgentToolCall,
  DeveloperMessage,
  DialogChanged,
  NodeFinished,
  NodeStarted,
  Paused,
  RunStarted,
  Unpaused,
} from '../src/core/events.ts';
import { request } from '../src/flow/form.ts';
import { FakeCommands } from './fake_commands.ts';
import { fakeClipboard, FakeDesk } from './fake_desk.ts';
import { choice, form } from './forms.ts';
import { stagesAt } from './progress.ts';
import { png, tempDir } from './toy.ts';

setColors(false);

const TYPING_KEYS = ['Enter — отправить', 'Esc — отмена', 'Shift+Enter — новая строка'];
const TYPING = keyRule(TYPING_KEYS, 100); // the rule while a message is typed
/** The input line's frame without its last row, the rule: the message typed over it. */
const typedOf = (frame: string | undefined) => (frame ?? '').split('\n').slice(0, -1).join('\n');

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

async function type(stdin: { write: (data: string) => void }, ...keys: string[]): Promise<void> {
  for (const key of keys) {
    stdin.write(key);
    await settle(10);
  }
  await settle();
}

const ENTER = '\r';
const ESC = '\x1b';
const BACKSPACE = '\x7f';
const UP = '\x1b[A';
const DOWN = '\x1b[B';
const LEFT = '\x1b[D';
const RIGHT = '\x1b[C';

describe('the line editor', () => {
  test('typing, Backspace, Enter', async () => {
    let submitted = null as string | null; // set by the callback
    const { stdin, lastFrame, unmount } = render(
      <LineEdit label="ответ: " initial="dev0" onSubmit={(t) => (submitted = t)} />,
    );
    await settle();
    expect(lastFrame()).toContain('ответ: dev0');
    await type(stdin, BACKSPACE, '1', ENTER);
    expect(submitted).toBe('dev1');
    unmount();
  });

  test('the cursor keys: typing and Backspace where the cursor is', async () => {
    let submitted = null as string | null; // set by the callback
    const { stdin, unmount } = render(<LineEdit label="" initial="abc" onSubmit={(t) => (submitted = t)} />);
    await type(stdin, LEFT, LEFT, 'X', RIGHT, BACKSPACE, '\x01', '<', '\x05', '>', ENTER); // Ctrl+A, Ctrl+E
    expect(submitted).toBe('<aXc>');
    unmount();
  });

  test('several lines: ↑/↓ keep the column', async () => {
    let submitted = null as string | null; // set by the callback
    const { stdin, unmount } = render(<LineEdit label="" initial="" multiline onSubmit={(t) => (submitted = t)} />);
    await type(stdin, 'a', 'b', 'c', ENTER, 'd', 'e', UP, '1', DOWN, '2', '\x04');
    expect(submitted).toBe('ab1c\nde2');
    unmount();
  });

  test('several lines: Enter a new line, Ctrl+D done', async () => {
    let submitted = null as string | null; // set by the callback
    const { stdin, lastFrame, unmount } = render(
      <LineEdit label="" initial="" multiline onSubmit={(t) => (submitted = t)} />,
    );
    await type(stdin, 'I', 'N', ENTER, 'G', 'E', 'T');
    expect(lastFrame()).toContain('IN\nGET');
    await type(stdin, '\x04');
    expect(submitted).toBe('IN\nGET');
    unmount();
  });
});

describe("a question's options", () => {
  const picks: unknown[] = [];
  const mount = () => {
    picks.length = 0;
    const prompt: Prompt = {
      kind: 'select',
      header: ['1/1  A?', '      why'],
      options: [{ label: 'x' }, { label: 'y' }, { label: 'z' }],
      initial: 1,
      other: 'свой ответ',
      resolve: (p: unknown) => picks.push(p),
    };
    return render(<PromptView prompt={prompt} />);
  };

  test('the cursor on the recommended one; arrows move it, wrapping; Enter picks', async () => {
    const { stdin, lastFrame, unmount } = mount();
    await settle();
    expect(lastFrame()).toContain('    › 2) y  ← рекомендую');
    expect(lastFrame()).toContain('      ✎ свой ответ…');
    expect(lastFrame()?.split('\n').slice(0, 3)).toEqual(['1/1  A?', '      why', '      1) x']); // the question right over its options
    await type(stdin, DOWN, DOWN, DOWN, ENTER); // y → z → own → x
    expect(picks).toEqual([{ index: 0 }]);
    unmount();
  });

  test('a number puts the cursor on its option', async () => {
    const { stdin, unmount } = mount();
    await type(stdin, '3', ENTER);
    expect(picks).toEqual([{ index: 2 }]);
    unmount();
  });

  test('more than nine options: the hint says 1–9, the digits reach that far, the rest ↑↓', async () => {
    const picked: unknown[] = [];
    const prompt: Prompt = {
      kind: 'select',
      options: Array.from({ length: 12 }, (_, i) => ({ label: `вариант ${i + 1}` })),
      initial: 0,
      other: null,
      mark: null,
      resolve: (p: unknown) => picked.push(p),
    };
    const { stdin, lastFrame, unmount } = render(<PromptView prompt={prompt} />);
    await settle();
    expect(lastFrame()).toContain('↑↓ или 1–9 — выбор · Enter — ответ');
    await type(stdin, '9', DOWN, DOWN, ENTER); // the ninth, then the eleventh
    expect(picked).toEqual([{ index: 10 }]);
    unmount();
  });

  test('no own answer (a yes/no, choices without text): no ✎ row, typed text is nothing; no mark', async () => {
    const picked: unknown[] = [];
    const prompt: Prompt = {
      kind: 'select',
      header: ['прервать?'],
      options: [{ label: 'да' }, { label: 'нет' }],
      initial: 1,
      other: null,
      mark: null,
      resolve: (p: unknown) => picked.push(p),
    };
    const { stdin, lastFrame, unmount } = render(<PromptView prompt={prompt} />);
    await settle();
    expect(lastFrame()).toContain('    › 2) нет');
    expect(lastFrame()).not.toContain('✎');
    expect(lastFrame()).not.toContain('рекомендую');
    expect(lastFrame()).toContain('↑↓ или 1–2 — выбор · Enter — ответ');
    expect(lastFrame()).not.toContain('свой ответ');
    await type(stdin, 'x', DOWN, ENTER); // x: nothing; нет → да (wraps)
    expect(picked).toEqual([{ index: 0 }]);
    unmount();
  });

  test('the own answer: Enter on its last row — typed text opens nothing; Esc and an empty one are back to the list', async () => {
    const { stdin, lastFrame, unmount } = mount();
    await type(stdin, 'q', '9'); // a letter, a number past the options: nothing
    expect(lastFrame()).toContain('    › 2) y');
    expect(lastFrame()).not.toContain('ответ:');
    await type(stdin, UP, UP, ENTER); // y → x → own
    expect(lastFrame()).toContain('Esc — назад к вариантам');
    expect(lastFrame()).toContain('      ответ:'); // a question's own answer
    await type(stdin, ENTER); // nothing typed: back
    expect(lastFrame()).toContain('2) y');
    await type(stdin, ENTER, 'н', 'е', 'т', ESC); // the cursor still on its row: opened again, left
    await settle(60);
    expect([picks, lastFrame()]).toEqual([[], expect.stringContaining('2) y')]);
    await type(stdin, ENTER, ...Array.from('свой'), ENTER);
    expect(picks).toEqual([{ text: 'свой' }]);
    unmount();
  });

  test("a form's choices: the one taking a comment in its place, numbered — Enter on it opens its own answer, labelled with it", async () => {
    const picked: unknown[] = [];
    const prompt: Prompt = {
      kind: 'select',
      options: [
        { label: 'принять' },
        { label: 'переписать', opens: true },
        { label: 'прервать', tone: 'danger' },
        { label: 'показать: Замечания', tone: 'action' },
      ],
      initial: 0,
      other: null,
      mark: null,
      resolve: (p: unknown) => picked.push(p),
    };
    const { stdin, lastFrame, unmount } = render(<PromptView prompt={prompt} />);
    await settle();
    expect(lastFrame()?.split('\n')).toEqual([
      '    › 1) принять',
      '      2) ✎ переписать…',
      '      3) прервать',
      '      4) показать: Замечания',
      '      ↑↓ или 1–4 — выбор · Enter — ответ',
    ]);
    await type(stdin, 'y'); // typing opens nothing
    expect(lastFrame()).not.toContain('переписать:');
    await type(stdin, '3', '2', ENTER); // a number puts the cursor on its row
    expect(lastFrame()).toContain('      переписать:');
    await type(stdin, ...Array.from('короче'), ENTER);
    expect(picked).toEqual([{ text: 'короче' }]);
    unmount();

    const again = render(<PromptView prompt={prompt} />);
    await type(again.stdin, '4', ENTER, '3', ENTER); // an action, then the danger choice: their indices
    expect(picked.slice(1)).toEqual([{ index: 3 }, { index: 2 }]);
    again.unmount();
  });
});

const IDLE = keyRule(['Ctrl+T — написать агенту', 'Esc — пауза', 'Ctrl+R — размышления'], 100); // the keys in the bottom rule; Ctrl+S: only when the step may be passed by; Ctrl+O: only once the run has a worktree
const PAUSED = keyRule(
  ['Enter — продолжить', 'Ctrl+C — остановить', 'Ctrl+T — написать', 'Ctrl+R — размышления'],
  100,
  '⏸ пауза · ',
);
const CTRL_T = '\x14';
const CTRL_S = '\x13';
const CTRL_O = '\x0f';
const CTRL_R = '\x12';
const TAB = '\t';

describe('the input line', () => {
  test('its keys: as many as fit, in their order, ` · …` when any is left out — the line never wraps', () => {
    expect([
      fitKeys(['a', 'bb', 'ccc'], 6),
      fitKeys(['a', 'bb', 'ccc'], 11),
      fitKeys(['a', 'bb', 'ccc'], 12),
      fitKeys(['long one'], 3),
    ]).toEqual(['a · …', 'a · bb · …', 'a · bb · ccc', 'lo…']);
    const narrow = (columns: number) =>
      keyRule(['Enter — ответить', 'Esc — назад к вариантам', 'Shift+Enter — новая строка'], columns);
    expect(narrow(40)).toBe(`── Enter — ответить · … ${'─'.repeat(16)}`);
    expect(narrow(60)).toBe(`── Enter — ответить · Esc — назад к вариантам · … ${'─'.repeat(10)}`); // the way out kept
    expect(keyRule(['Enter — ответить'], 30, 'кто-то очень долго ждёт ответа › ')).toHaveLength(30); // a long lead: cut
  });

  test('Ctrl+S, when the step may be passed by, asks to; Ctrl+S again does, any other key keeps it; else refused at once', async () => {
    const engine = new FakeCommands();
    engine.skippable = true;
    engine.skips = [{ node: 'plan' }, { refused: 'нельзя' }];
    const printed: string[] = [];
    const dispatcher = new Dispatcher(engine, (line) => printed.push(line));
    const { stdin, lastFrame, unmount } = render(
      <InputLine dispatcher={dispatcher} node="plan" onThinking={() => undefined} />,
    );
    await settle();
    expect(lastFrame()).toContain('Ctrl+S — пропуск шага');
    await type(stdin, 's'); // a plain s is nothing now
    expect(lastFrame()).not.toContain('Пропустить шаг');
    await type(stdin, CTRL_S);
    expect(lastFrame()).toBe('Пропустить шаг plan? Ctrl+S — да · другая клавиша — нет'); // one row, in the rule's place
    await type(stdin, 'x');
    expect([engine.asked, lastFrame()]).toEqual([[], expect.stringContaining('Ctrl+S — пропуск шага')]);
    await type(stdin, CTRL_S, CTRL_S);
    await type(stdin, CTRL_S, CTRL_S);
    expect([engine.asked, printed]).toEqual([['skip', 'skip'], ['нельзя']]);

    engine.skippable = false; // the next step: the scenario doesn't pass it by
    dispatcher.event(new NodeStarted('build'));
    await settle();
    expect(lastFrame()).not.toContain('Ctrl+S');
    await type(stdin, CTRL_S); // no question: the engine's refusal
    expect(lastFrame()).not.toContain('Пропустить');
    expect([engine.asked, printed]).toEqual([
      ['skip', 'skip', 'skip'],
      ['нельзя', 'сейчас нет шага, который можно пропустить'],
    ]);
    unmount();
  });

  test("Ctrl+T opens a message to whom the engine gives it; Tab picks another — the current agent first; a waiting agent's reply; Esc drops", async () => {
    const engine = new FakeCommands();
    const dispatcher = new Dispatcher(engine, () => undefined, true);
    let toggled = 0;
    const { stdin, lastFrame, unmount } = render(<InputLine dispatcher={dispatcher} onThinking={() => toggled++} />);
    await settle();
    expect(lastFrame()).toBe(IDLE);

    await type(stdin, 'r'); // a plain r is nothing now
    expect(toggled).toBe(0);
    await type(stdin, CTRL_R, CTRL_R);
    expect(toggled).toBe(2);

    await type(stdin, 'с', 'т', 'о', 'п', '@', 'm'); // idle: typing goes nowhere, `@` and the old `m` open nothing
    expect([engine.messages, lastFrame()]).toEqual([[], IDLE]);
    await type(stdin, CTRL_T);
    expect(lastFrame()).toBe(`supervisor ›\n${TYPING}`); // the prompt over the rule, the rule with its keys; nobody else to give it to
    await type(stdin, ...Array.from('используй ретраи'), ENTER);
    expect(engine.messages).toEqual([['используй ретраи', undefined]]);

    engine.agents = ['tester', 'coder']; // the engine's order: tester is current
    dispatcher.event(new DialogChanged(['coder', 'tester'], []));
    await type(stdin, CTRL_T);
    const several = [
      'Enter — отправить',
      'Esc — отмена',
      'Tab — кому: tester, coder, supervisor, всем', // after the way out: a narrow rule drops from the end
      'Shift+Enter — новая строка',
    ];
    expect(lastFrame()).toBe(`supervisor ›\n${keyRule(several, 100)}`);
    await type(stdin, TAB);
    expect(typedOf(lastFrame())).toBe('tester ›'); // the current agent first
    await type(stdin, TAB, ...Array.from('почему так?'));
    expect(lastFrame()).toContain('coder › почему так?');
    await type(stdin, ENTER);
    expect(engine.messages.at(-1)).toEqual(['почему так?', { agent: 'coder' }]);

    engine.agents = ['coder', 'tester'];
    dispatcher.event(new DialogChanged(['coder', 'tester'], ['coder']));
    await settle();
    expect(lastFrame()).toContain('coder ждёт ответа › Ctrl+T — ответить · Enter — пусть продолжает');
    await type(stdin, CTRL_T, ...Array.from('потому что'), ENTER); // the engine gives it to the waiting agent
    await type(stdin, ENTER); // Enter alone: back to the task
    expect(engine.messages.slice(-2)).toEqual([
      ['потому что', undefined],
      ['', undefined],
    ]);

    dispatcher.event(new DialogChanged(['coder', 'tester'], []));
    await type(stdin, CTRL_T, 'x', 'y', 'z', ESC); // Esc: dropped, no pause
    await settle(60);
    expect([engine.messages.length, engine.asked]).toEqual([4, []]);
    expect(lastFrame()).toBe(IDLE);
    unmount();
  });

  test('Esc pauses the run: the rule says so, Enter goes on; a message meanwhile; Esc again is nothing', async () => {
    const engine = new FakeCommands();
    const dispatcher = new Dispatcher(engine, () => undefined, true);
    const { stdin, lastFrame, unmount } = render(<InputLine dispatcher={dispatcher} onThinking={() => undefined} />);
    await type(stdin, ESC);
    await settle(60);
    expect(engine.asked).toEqual(['pause']);
    dispatcher.event(new Paused('code')); // the engine's event: paused
    await settle();
    expect(lastFrame()).toBe(PAUSED);

    await type(stdin, ESC);
    await settle(60);
    await type(stdin, CTRL_T, ...Array.from('подумай ещё'), ENTER); // a message while paused
    expect([engine.asked, engine.messages]).toEqual([['pause'], [['подумай ещё', undefined]]]);
    await type(stdin, ENTER);
    expect(engine.asked).toEqual(['pause', 'unpause']);
    dispatcher.event(new Unpaused('code'));
    await settle();
    expect(lastFrame()).toBe(IDLE);
    unmount();
  });
});

const CTRL_V = '\x16';
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

describe('attachments in the inputs', () => {
  test("a message: Ctrl+V attaches the clipboard's image and files — masks in the line; Backspace takes a mask whole; ←/→ jump it; Enter sends the tokens", async () => {
    const engine = new FakeCommands();
    const dispatcher = new Dispatcher(engine, () => undefined, true);
    const desk = new FakeDesk();
    const printed: string[] = [];
    const attacher = new Attacher(
      desk,
      fakeClipboard({ kind: 'image', png: png(652, 408) }, { kind: 'files', paths: ['/x/report.pdf'] }),
      (lines) => printed.push(...lines),
    );
    const { stdin, lastFrame, unmount } = render(
      <Attaching.Provider value={attacher}>
        <InputLine dispatcher={dispatcher} onThinking={() => undefined} />
      </Attaching.Provider>,
    );
    await type(stdin, CTRL_T);
    expect(lastFrame()).toBe(`supervisor ›\n${keyRule([...TYPING_KEYS, 'Ctrl+V — вложить'], 100)}`);
    await type(stdin, ...Array.from('глянь'), CTRL_V, CTRL_V, 'x');
    expect(lastFrame()).toContain('supervisor › глянь [image #1] [file: report.pdf] x');
    expect(printed).toEqual(['📎 clipboard.png — картинка 652×408, 1 КБ', '📎 report.pdf — файл, 1 КБ']);

    await type(stdin, BACKSPACE, BACKSPACE, BACKSPACE); // x, the space, the file's mask — whole
    expect(typedOf(lastFrame())).toEndWith('supervisor › глянь [image #1]'); // the space after it kept: the terminal trims it
    expect(lastFrame()).not.toContain('report.pdf');
    expect(desk.forgotten).toEqual(['att-00000002']);
    await type(stdin, LEFT, LEFT, '!', RIGHT, '?'); // over the space, over the mask whole
    expect(typedOf(lastFrame())).toEndWith('supervisor › глянь ![image #1]?');
    await type(stdin, ENTER);
    expect(engine.messages).toEqual([[`глянь !${tokenOf('att-00000001')}? `, undefined]]);
    expect(desk.forgotten).toEqual(['att-00000002']); // what was sent stays
    unmount();
  });

  test("idle, Ctrl+V opens a message with the clipboard's content; Esc drops it and its attachments", async () => {
    const engine = new FakeCommands();
    const dispatcher = new Dispatcher(engine, () => undefined, true);
    const desk = new FakeDesk();
    const attacher = new Attacher(desk, fakeClipboard({ kind: 'image', png: png(1, 1) }), () => undefined);
    const { stdin, lastFrame, unmount } = render(
      <Attaching.Provider value={attacher}>
        <InputLine dispatcher={dispatcher} onThinking={() => undefined} />
      </Attaching.Provider>,
    );
    await type(stdin, CTRL_V);
    expect(typedOf(lastFrame())).toEndWith('supervisor › [image #1]');
    await type(stdin, ESC);
    await settle(60);
    expect([engine.messages, desk.forgotten]).toEqual([[], ['att-00000001']]);
    unmount();
  });

  test("a file dragged in (a paste of its path) is attached; a paste of text stays text; without the engine's attachments, a path is text", async () => {
    const dir = tempDir('musher-ui-drop-');
    const shot = join(dir, 'my shot.png');
    writeFileSync(shot, png(1, 1));
    const engine = new FakeCommands();
    const desk = new FakeDesk();
    const printed: string[] = [];
    const attacher = new Attacher(desk, fakeClipboard(), (lines) => printed.push(...lines));
    const { stdin, lastFrame, unmount } = render(
      <Attaching.Provider value={attacher}>
        <InputLine
          dispatcher={new Dispatcher(engine, () => undefined, true)}

          onThinking={() => undefined}
        />
      </Attaching.Provider>,
    );
    await type(stdin, paste('idle text goes nowhere'));
    expect(lastFrame()).not.toContain('idle text');
    await type(stdin, CTRL_T, ...Array.from('см'), paste(shot.replaceAll(' ', '\\ ')), paste('и /etc/hosts тоже'));
    expect(lastFrame()).toContain('supervisor › см [image #1] и /etc/hosts тоже');
    expect(desk.made.map((a) => a.name)).toEqual(['my shot.png']);
    expect(printed).toEqual(['📎 my shot.png — картинка 652×408, 1 КБ']);
    await type(stdin, ESC);
    await settle(60);
    await type(stdin, paste(`'${shot}'`)); // idle, a file dropped opens a message with it
    expect(typedOf(lastFrame())).toEndWith('supervisor › [image #1]');
    unmount();

    let submitted = null as string | null; // set by the callback
    const plain = render(<LineEdit label="" initial="" onSubmit={(t) => (submitted = t)} />);
    await type(plain.stdin, paste(shot), CTRL_V, ENTER);
    expect(submitted).toBe(shot);
    plain.unmount();
  });

  test("a form's text: Ctrl+V in a field, the answer carries the token; the keys say so", async () => {
    const desk = new FakeDesk();
    const attacher = new Attacher(desk, fakeClipboard({ kind: 'files', paths: ['/x/trace.log'] }), () => undefined);
    let submitted = null as string | null; // set by the callback
    const { stdin, lastFrame, unmount } = render(
      <Attaching.Provider value={attacher}>
        <PromptView prompt={{ kind: 'multiline', label: 'Замечания', resolve: (t) => (submitted = t) }} />
      </Attaching.Provider>,
    );
    await settle();
    expect(lastFrame()).toContain('Ctrl+V — вложить');
    await type(stdin, ...Array.from('см'), CTRL_V);
    expect(lastFrame()).toEndWith('см [file: trace.log]');
    await type(stdin, '\x04');
    expect(submitted).toBe(`см ${tokenOf('att-00000001')} `);
    unmount();
  });

  test("the shell: the view's inputs attach through the engine; the log shows a delivered message's attachments masked", async () => {
    const screen = new Screen(() => undefined);
    const view = InkView.over(screen, 80, fakeClipboard({ kind: 'image', png: png(1, 1) }));
    const desk = new FakeDesk();
    view.attachments(desk);
    const engine = new FakeCommands();
    const { stdin, frames, lastFrame, unmount } = render(<Shell screen={screen} />);
    view.event(new NodeStarted('code'));
    view.live(new Dispatcher(engine, (line) => view.print([line]), true));
    await settle();
    await type(stdin, CTRL_T, ...Array.from('см'), CTRL_V);
    expect(lastFrame()).toContain('supervisor › см [image #1]'); // over the stages and the status line
    await type(stdin, ENTER);
    const sent = engine.messages[0]?.[0] ?? '';
    view.event(new DeveloperMessage(['coder'], sent.trim(), 'direct')); // as the engine delivers it
    await settle();
    expect(frames.join('\n')).toContain('📎 clipboard.png — картинка 652×408, 1 КБ');
    expect(frames.join('\n')).toContain('→ coder: см [image #1]');
    expect(frames.join('\n')).not.toContain('[attachment:');
    unmount();
  });
});

describe('the bottom area', () => {
  test('pinned: the whole screen but a row first; log lines take its empty top; taller content raises it', () => {
    const screen = new Screen(() => undefined);
    screen.settle([], 80, 30);
    expect(screen.floor).toBe(29);
    screen.settle(['a', 'x'.repeat(170)], 80, 30); // 1 row + 3 rows
    expect(screen.floor).toBe(25);
    screen.grow(27, 30);
    expect(screen.floor).toBe(27);
    screen.settle(
      Array.from({ length: 40 }, () => 'l'),
      80,
      30,
    );
    expect(screen.floor).toBe(0);
    screen.grow(40, 30);
    expect(screen.floor).toBe(29); // never the whole screen: Ink would clear it on every frame
  });

  test("held, Ink's writes go out at once: a frame never without the log lines it was made for", async () => {
    const written: string[] = [];
    const stdout = {
      writable: true,
      write: (chunk: string) => written.push(chunk) > 0,
    } as unknown as NodeJS.WriteStream;
    const batch = gathered(stdout);
    const screen = new Screen(() => undefined);
    screen.batch = batch;

    screen.write(['log line']); // a batch arrives: held
    batch.stdout.write('\x1b[?2026hframe, lowered\x1b[?2026l');
    await new Promise<void>((resolve) => batch.stdout.write('', () => resolve())); // Ink waiting for its writes
    batch.stdout.write('log line\nframe');
    expect(written).toEqual([]);
    batch.release(); // the lines are out
    expect(written).toEqual(['\x1b[?2026hframe, loweredlog line\nframe\x1b[?2026l']);

    batch.stdout.write('tick'); // not held: as it comes
    expect(written.at(-1)).toBe('tick');
  });

  test('after a resize, the latest log lines that fit are drawn again', () => {
    const screen = new Screen(() => undefined);
    screen.write(['one', 'two', 'x'.repeat(90), 'three']);
    expect(screen.tail(3, 80)).toEqual(['x'.repeat(90), 'three']);
    expect(screen.tail(10, 80)).toEqual(['one', 'two', 'x'.repeat(90), 'three']);
  });
});

describe('the shell', () => {
  test("the run's stages over the status line, in place of its top rule, no wider than the terminal", async () => {
    const screen = new Screen(() => undefined);
    const view = InkView.over(screen, 80);
    const { lastFrame, unmount } = render(<Shell screen={screen} />);
    const stages = [
      { name: 'план', nodes: ['plan'] },
      { name: 'код', nodes: ['code', 'verify'] },
      { name: 'MR', nodes: ['mr'] },
    ];
    view.event(new RunStarted('r1', 'flow', false, stagesAt(stages, 'plan')));
    view.event(new NodeStarted('plan'));
    view.event(new NodeFinished('plan', 1, 'done', 'code', [], stagesAt(stages, 'code', { behind: ['план'] })));
    view.event(new NodeStarted('code'));
    view.live(new Dispatcher(new FakeCommands(), (line) => view.print([line])));
    await settle();
    const bottom = Bun.stripANSI(lastFrame() ?? '').split('\n');
    const rail = bottom.findIndex((l) => l.includes('◉ код ◐○'));
    expect(bottom[rail]).toMatch(/^✔ план ━+ ◉ код ◐○ ┄+ ○ MR ─+ 2\/4$/);
    expect(bottom[rail + 1]).toContain('⏱'); // the status line under it
    for (const line of bottom) expect(line.length).toBeLessThanOrEqual(100);
    unmount();
  });

  test("paused: ⏸ for the spinner and in the agents' rows, the log says so, the rule says how to go on", async () => {
    const screen = new Screen(() => undefined);
    const view = InkView.over(screen, 80);
    const { frames, lastFrame, unmount } = render(<Shell screen={screen} />);
    const dispatcher = new Dispatcher(new FakeCommands(), (line) => view.print([line]));
    view.event(new NodeStarted('code'));
    view.live(dispatcher);
    view.event(new AgentStarted('code', 'coder'));
    for (const take of [view, dispatcher]) take.event(new Paused('code')); // the session gives each event to both
    await settle();
    const bottom = Bun.stripANSI(lastFrame() ?? '').split('\n');
    expect(bottom.find((l) => l.includes('⏱'))).toMatch(/^⏸ code │ coder/);
    expect(bottom.find((l) => l.startsWith('  code'))).toContain('⏸ пауза');
    expect(bottom.at(-1)).toMatch(/^── ⏸ пауза · Enter — продолжить · Ctrl\+C — остановить · Ctrl\+T — написать/);
    expect(frames.join('\n')).toContain('⏸ пауза: агенты остановлены');
    unmount();
  });

  test("a dry run's engine, told at open: dry-run on the status line and its line in the log before any event, once", async () => {
    const screen = new Screen(() => undefined);
    const view = InkView.over(screen, 80);
    const { frames, lastFrame, unmount } = render(<Shell screen={screen} />);
    view.showDryRun(); // at open: a resume that only shows its form again has no run_started
    view.live(new Dispatcher(new FakeCommands(), (line) => view.print([line])));
    await settle();
    const line = 'dry-run: агенты отвечают заготовками из musher.dry-run.yaml';
    const said = () => frames.join('\n').split(line).length - 1;
    const bottom = Bun.stripANSI(lastFrame() ?? '').split('\n');
    expect(bottom.find((l) => l.includes('⏱'))).toMatch(/^. dry-run /);
    expect(said()).toBeGreaterThan(0);
    const before = said();
    view.event(new RunStarted('r1', 'flow', true, [], true)); // the form answered: the run goes on
    view.event(new NodeStarted('code'));
    await settle();
    expect(said()).toBe(before); // not said again
    expect(
      Bun.stripANSI(lastFrame() ?? '')
        .split('\n')
        .find((l) => l.includes('⏱')),
    ).toMatch(/^. dry-run │ code/);
    unmount();
  });

  test("a message typed sits right over the stages, under the agents' rows: the stages, the status line and the rule stay put", async () => {
    const screen = new Screen(() => undefined);
    const view = InkView.over(screen, 80);
    const { stdin, lastFrame, unmount } = render(<Shell screen={screen} />);
    const stages = [
      { name: 'заметка', nodes: ['code'] },
      { name: 'решение', nodes: ['approve'] },
    ];
    view.event(new RunStarted('r1', 'flow', false, stagesAt(stages, 'code')));
    view.event(new NodeStarted('code'));
    view.live(new Dispatcher(new FakeCommands(), (line) => view.print([line]), true));
    view.event(new AgentStarted('code', 'coder'));
    await settle();
    const rows = () => Bun.stripANSI(lastFrame() ?? '').split('\n');
    /** Where each is, as a row from the bottom (1: the last row; 0: not there). */
    const where = () => {
      const now = rows();
      const from = (at: number) => (at < 0 ? 0 : now.length - at);
      return {
        agent: from(now.findIndex((l) => l.startsWith('  code'))),
        message: from(now.findIndex((l) => l.startsWith('supervisor ›'))),
        stages: from(now.findIndex((l) => l.includes('◉ заметка'))),
        status: from(now.findIndex((l) => l.includes('⏱'))),
      };
    };
    expect(where()).toEqual({ agent: 4, message: 0, stages: 3, status: 2 }); // the rule under them all
    await type(stdin, CTRL_T);
    expect(rows().at(-1)).toBe(TYPING); // the keys stay in the rule; none in the message
    expect(where()).toEqual({ agent: 5, message: 4, stages: 3, status: 2 }); // the agent's row goes up
    await type(stdin, 'a', '\x1b\r', 'b'); // Option+Enter: a message of two rows
    expect(rows().join('\n')).toContain('supervisor › a\nb');
    expect([where(), rows().at(-1)]).toEqual([{ agent: 6, message: 5, stages: 3, status: 2 }, TYPING]);
    await type(stdin, ESC);
    await settle(60);
    expect(where()).toEqual({ agent: 4, message: 0, stages: 3, status: 2 });
    expect(rows().at(-1)).toMatch(/^── Ctrl\+T — написать агенту · Esc — пауза/);
    unmount();
  });

  test("the log's lines above; the input line and the status line while agents work; a form's prompt instead", async () => {
    const screen = new Screen(() => undefined);
    const view = InkView.over(screen, 80);
    const { stdin, frames, lastFrame, unmount } = render(<Shell screen={screen} />);
    view.event(new NodeStarted('code'));
    view.live(new Dispatcher(new FakeCommands(), (line) => view.print([line])));
    await settle();
    expect(frames.join('\n')).toContain('── code ──');
    expect(lastFrame()).toContain('── Ctrl+T — написать агентам · Esc — пауза · Ctrl+R — размышления ──'); // the keys in the bottom rule
    expect(lastFrame()).not.toContain('Ctrl+S'); // nothing to pass by
    expect(lastFrame()).not.toContain('Ctrl+O'); // no worktree yet
    expect(Bun.stripANSI(lastFrame() ?? '')).toContain('⏱ ');

    view.event(new AgentStarted('coder'));
    view.event(new AgentThinking('coder', 'считаю барьер'));
    view.event(new AgentToolCall('coder', 'Bash', 'go test ./...'));
    await settle(150);
    const bottom = Bun.stripANSI(lastFrame() ?? '').split('\n');
    expect(bottom.findIndex((l) => l.includes('coder') && l.includes('⏺ Bash go test ./...'))).toBeLessThan(
      bottom.findIndex((l) => l.includes('⏱')),
    );
    expect(bottom.find((l) => l.includes('⏱'))).not.toContain('Bash'); // the status line: no current command
    expect(frames.join('\n')).not.toContain('считаю барьер'); // the thinking: hidden
    await type(stdin, CTRL_R);
    expect(frames.join('\n')).toContain('✻ считаю барьер'); // shown: the latest first
    expect(frames.join('\n')).toContain('размышления агентов показаны (Ctrl+R — скрыть)');
    view.event(new AgentFinished('coder', 1, 1, 0, false));

    view.live(null);
    const answer = view.ask(
      request('gate', form({ title: 'Gate', choices: [choice('ok', 'дальше'), choice('stop', 'стоп')] })),
    );
    await settle();
    expect(frames.join('\n')).toContain('── Gate ──');
    expect(lastFrame()).toContain('    › 1) дальше\n      2) стоп'); // the choices: a list, like a question's
    const shown = Bun.stripANSI(lastFrame() ?? '').split('\n');
    expect(shown.findIndex((l) => l.includes('2) стоп'))).toBeLessThan(shown.findIndex((l) => l.includes('⏱'))); // the prompt over the status line
    expect(shown.find((l) => l.includes('⏱'))).toMatch(/^\? code/); // no spinner while a form waits
    expect(lastFrame()).not.toContain('Ctrl+T — написать'); // no input line: its keys would take the answer's
    expect(shown.at(-1)).toMatch(/^── ↑↓ или 1–2 — выбор · Enter — ответ ─+$/); // the form's keys in the bottom rule, not under the choices
    expect(shown.at(-2)).toContain('⏱'); // the status line where it was while agents worked
    expect(bottom.at(-2)).toContain('⏱');
    let opened = 0;
    screen.onEditor = () => opened++;
    await type(stdin, CTRL_O); // Ctrl+O works over a form too
    expect(opened).toBe(1);
    await type(stdin, DOWN, ENTER);
    expect(await answer).toMatchObject({ choice: 'stop' });
    expect(frames.join('\n')).toMatch(/^ {2}→ стоп$/m); // the answer in the log, not dim

    const asked = view.ask(
      request('q', form({ title: 'Q', questions: [{ question: 'A?', options: ['x', 'y'], recommended: 0 }] })),
    );
    await settle();
    await type(stdin, DOWN, ENTER, ENTER); // y; no remarks
    expect(await asked).toEqual({ answers: [{ option: 1 }], comment: null, values: {} });
    expect(frames.join('\n')).toContain('      → y'); // the log keeps the answer, not the list

    const dropped = view.ask(request('gate', form({ title: 'Gate', choices: [choice('ok')] })));
    await settle();
    screen.interrupt(); // Ctrl-C on a form: no answer (the session leaves the run waiting)
    expect(await dropped).toBeNull();
    unmount();
  });
});

describe('lines and big pastes in the inputs', () => {
  const SHIFT_ENTER = '\x1b\r'; // what Option+Enter sends; Shift+Enter in the kitty protocol is `\x1b[13;2u`
  const BIG = 'l1\nl2\nl3\nl4';
  const frameOf = (lastFrame: () => string | undefined) => Bun.stripANSI(lastFrame() ?? '');

  test('a message: Shift+Enter a new line, ↑/↓ between lines, Enter sends the lines', async () => {
    const engine = new FakeCommands();
    const dispatcher = new Dispatcher(engine, () => undefined, true);
    const { stdin, lastFrame, unmount } = render(<InputLine dispatcher={dispatcher} onThinking={() => undefined} />);
    await type(stdin, CTRL_T, 'a', SHIFT_ENTER, 'b', 'c');
    expect(frameOf(lastFrame)).toContain('supervisor › a\nbc');
    await type(stdin, UP, 'X', '\x1b[13;2u', 'z');
    expect(frameOf(lastFrame)).toContain('supervisor › aX\nz\nbc');
    await type(stdin, ENTER);
    expect(engine.messages).toEqual([['aX\nz\nbc', undefined]]);
    unmount();
  });

  test('a message: a small paste keeps its newlines; a big one is a mask, sent in full; Backspace takes the mask', async () => {
    const engine = new FakeCommands();
    const dispatcher = new Dispatcher(engine, () => undefined, true);
    const { stdin, lastFrame, unmount } = render(<InputLine dispatcher={dispatcher} onThinking={() => undefined} />);
    await type(stdin, CTRL_T, paste('one\ntwo'));
    expect(frameOf(lastFrame)).toContain('supervisor › one\ntwo');

    await type(stdin, ...Array.from('!'), paste(BIG), '?');
    expect(frameOf(lastFrame)).toContain('supervisor › one\ntwo![вставка #1: 4 строки]?');
    expect(frameOf(lastFrame)).not.toContain('l1');
    await type(stdin, ENTER);
    expect(engine.messages).toEqual([[`one\ntwo!${BIG}?`, undefined]]);

    await type(stdin, CTRL_T, paste(BIG), BACKSPACE);
    expect(frameOf(lastFrame)).not.toContain('вставка');
    await type(stdin, paste('y'.repeat(501)), ENTER);
    expect(engine.messages.at(-1)).toEqual(['y'.repeat(501), undefined]);
    unmount();
  });

  test("a form's answer: Enter submits, Shift+Enter a new line; pasted newlines stay; a big paste is a mask", async () => {
    let submitted = null as string | null; // set by the callback
    const { stdin, lastFrame, unmount } = render(
      <LineEdit label="ответ: " initial="" onSubmit={(t) => (submitted = t)} />,
    );
    await type(stdin, 'a', SHIFT_ENTER, 'b', paste('x\ny'));
    expect(frameOf(lastFrame)).toContain('ответ: a\nbx\ny');
    await type(stdin, paste(BIG), UP);
    expect(frameOf(lastFrame)).toContain('ответ: a\nbx\ny[вставка #1: 4 строки]');
    await type(stdin, ENTER);
    expect(submitted).toBe(`a\nbx\ny${BIG}`);
    unmount();
  });

  test("a question's own answer: a paste that opens it goes in as a paste", async () => {
    const picks: unknown[] = [];
    const prompt: Prompt = {
      kind: 'select',
      options: [{ label: 'x' }],
      initial: 0,
      other: 'свой',
      resolve: (p: unknown) => picks.push(p),
    };
    const { stdin, lastFrame, unmount } = render(<PromptView prompt={prompt} />);
    await type(stdin, paste('p\nq\nr'));
    expect(frameOf(lastFrame)).toContain('ответ: [вставка #1: 3 строки]');
    await type(stdin, ENTER);
    expect(picks).toEqual([{ text: 'p\nq\nr' }]);
    unmount();
  });

  test('the cursor stands where the drawn text ends: spaces at the edge, a long unbroken token, a full row', async () => {
    const edge = `${'x'.repeat(98)} yy zz`; // the space is the 99th character of its row
    const token = `ab cd ${'z'.repeat(250)}`;
    const full = 'q'.repeat(99);
    for (const text of [edge, token, full, `${full}\nend`, `${edge}\n`]) {
      const { lastFrame, unmount } = render(<LineEdit label="" initial={text} onSubmit={() => undefined} />);
      await settle();
      const lines = frameOf(lastFrame).split('\n');
      const at = cursorIn(text, 100);
      expect(lines).toEqual(hardRows(text, 99).map((row) => row.trimEnd())); // Ink trims the rows' ends
      expect([lines.length - 1, lines[at.y]?.length]).toEqual([at.y, at.x]); // the cursor at the text's end
      unmount();
    }
  });
});
