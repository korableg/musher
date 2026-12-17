/** @jsxRuntime automatic @jsxImportSource react — whatever tsconfig the runner finds (a scenario's, the cwd's) */

/**
 * The terminal: the run's log above, an area pinned to the bottom. The log's lines are written with Ink's
 * `useStdout().write` — raw lines the terminal wraps itself and rewraps on resize (Ink's `<Static>` would wrap them
 * hard at the width of the moment); only a form's framed blocks are wrapped by musher, to keep their right edge. The
 * bottom area, while agents work: a row per agent with its current tool call, a message being typed
 * (`input_line.tsx`), the run's stages, the status line and the bottom rule with the keys; while a form is asked, its
 * prompt (`prompts.tsx`) where the message would be and the form's keys in the rule — whatever is typed sits right
 * over the stages, so the stages, the status line and the rule stay put. The agents' thinking stays out of the log
 * until Ctrl+R shows it. The terminal mechanics under Ink (the screen model, the cursor, the batched writes) are
 * `screen.ts`'s.
 */

import type { Writable } from 'node:stream';
import { Box, measureElement, render, Text, useApp, useInput, useStdout, type DOMElement } from 'ink';
import {
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import type { FlowEvent } from '../core/events.ts';
import type { Answer, FormRequest } from '../flow/form.ts';
import { CLEAR_SCREEN, HIDE_CURSOR, paint } from './ansi.ts';
import { systemClipboard, type Clipboard } from './clipboard.ts';
import { Attacher, type Desk } from './compose.ts';
import type { Dispatcher } from './dispatch.ts';
import { editText, textEditor, type TextEditor } from './editor.ts';
import { answerForm, echo, type FormIO, type Picked } from './form.ts';
import { InputLine } from './input_line.tsx';
import { Attaching, keyRule, Keys } from './inputs.tsx';
import { Journal } from './journal.ts';
import { EDITOR_KEY, editorKey } from './keys.ts';
import { PromptView } from './prompts.tsx';
import { gathered, hiddenCursor, Screen, type Prompt } from './screen.ts';
import type { View, ViewOptions } from './session.ts';
import type { StatusLine } from './status_line.ts';
import { columnsOf, DEFAULT_COLUMNS, rowsOf } from './text.ts';

const RESIZE_DEBOUNCE_MS = 60; // the terminal sends a burst of resizes
const STATUS_TICK_MS = 125; // the spinner and the timers of the status line

class Cancelled extends Error {}

/** What the Ink view is opened with: its streams, besides a view's options. */
export interface InkViewOptions extends ViewOptions {
  stdout: Writable & { columns?: number };
  stdin: NodeJS.ReadableStream;
  clipboard?: Clipboard;
  /** When the invocation began (`performance.now()`, seconds): the status line's clock counts from it. */
  started?: number;
}

export class InkView implements View {
  readonly screen: Screen;
  private readonly journal: Journal;
  private readonly controller = new AbortController();

  private constructor(
    private readonly instance: { unmount: () => void; waitUntilExit: () => Promise<unknown> } | null,
    screen: Screen,
    private readonly out: { columns?: number },
    verbose: boolean,
    private readonly texts: TextEditor = textEditor(null),
    private readonly clipboard: Clipboard = systemClipboard(),
  ) {
    this.screen = screen;
    this.journal = new Journal({ verbose, columns: () => this.columns, thinking: screen.thinking });
    screen.onThinking = (on) => {
      const lines = this.journal.showThinking(on);
      screen.write([
        paint(
          on ? '✻ размышления агентов показаны (Ctrl+R — скрыть)' : '✻ размышления агентов скрыты (Ctrl+R — показать)',
          'dim',
        ),
        ...lines,
      ]);
    };
  }

  static async open(opts: InkViewOptions): Promise<InkView> {
    const screen = new Screen(() => view.interrupt()); // Ctrl+C: the view below exists by then
    if (opts.started !== undefined) screen.status.started = opts.started;
    const cursor = hiddenCursor(opts.stdout as NodeJS.WriteStream);
    const batch = gathered(cursor.stdout);
    screen.batch = batch;
    const instance = render(<Shell screen={screen} />, {
      stdout: batch.stdout,
      stdin: opts.stdin as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    void instance.waitUntilExit().finally(() => {
      batch.flush();
      cursor.stop();
    });
    const view = new InkView(
      instance,
      screen,
      opts.stdout,
      opts.verbose ?? false,
      textEditor(opts.editor ?? null),
      opts.clipboard,
    );
    return view;
  }

  /** A view over a screen mounted elsewhere (tests). */
  static over(screen: Screen, columns = DEFAULT_COLUMNS, clipboard?: Clipboard): InkView {
    return new InkView(null, screen, { columns }, false, textEditor(null), clipboard);
  }

  get columns(): number {
    return this.out.columns ?? DEFAULT_COLUMNS;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  interrupt(): void {
    this.controller.abort();
  }

  event(e: FlowEvent): void {
    this.screen.status.event(e);
    const lines = this.journal.event(e);
    if (lines.length) this.screen.write(lines);
    else this.screen.changed();
  }

  async ask(form: FormRequest): Promise<Answer | null> {
    try {
      return await answerForm(form, this.io());
    } catch (error) {
      if (error instanceof Cancelled) return null;
      throw error;
    }
  }

  refused(_form: FormRequest, error: string): void {
    this.screen.write([paint(error, 'yellow')]);
  }

  async line(prompt: string): Promise<string | null> {
    try {
      return await this.io().line(prompt);
    } catch (error) {
      if (error instanceof Cancelled) return null;
      throw error;
    }
  }

  print(lines: readonly string[]): void {
    this.screen.write(lines);
  }

  live(dispatcher: Dispatcher | null): void {
    this.screen.live(dispatcher);
  }

  editor(open: () => void, ready: () => boolean): void {
    this.screen.onEditor = open;
    this.screen.editorReady = ready;
  }

  attachments(desk: Desk): void {
    this.journal.find = (id) => desk.attachment(id);
    this.screen.attach(new Attacher(desk, this.clipboard, (lines) => this.screen.write(lines)));
  }

  /** A dry run's engine: `dry-run` on the status line and its line in the log from the first screen. */
  showDryRun(): void {
    this.screen.status.dryRun = true;
    this.screen.write([this.journal.dryRunLine()]);
  }

  async close(): Promise<void> {
    if (this.instance === null) return;
    this.screen.collapse(); // the empty rows of the bottom area aren't left behind
    await new Promise((resolve) => setTimeout(resolve, 20)); // the last lines written
    this.instance.unmount();
    await this.instance.waitUntilExit();
  }

  /** The form's dialog on the bottom prompt; Ctrl+C drops it. */
  private io(): FormIO {
    const ask = <T,>(make: (resolve: (value: T) => void) => Prompt) =>
      new Promise<T>((resolve, reject) => {
        this.screen.ask(
          make((value) => {
            this.screen.answered();
            resolve(value);
          }),
          () => reject(new Cancelled()),
        );
      });
    return {
      columns: this.columns,
      // the answers echoed with their attachments masked
      print: (lines) => this.screen.write(lines.map((line) => this.journal.mask(line))),
      line: (label, initial = '') => ask<string>((resolve) => ({ kind: 'line', label, initial, resolve })),
      multiline: (label, cancellable) => ask<string>((resolve) => ({ kind: 'multiline', label, cancellable, resolve })),
      confirm: async (label, initial) => {
        // a list, like the questions: да / нет
        const picked = await ask<Picked>((resolve) => ({
          kind: 'select',
          header: [label],
          options: [{ label: 'да' }, { label: 'нет' }],
          initial: initial ? 0 : 1,
          other: null,
          mark: null,
          resolve,
        }));
        const yes = 'index' in picked && picked.index === 0;
        this.screen.write([echo(`${label} ${yes ? 'да' : 'нет'}`)]);
        return yes;
      },
      select: (list) => ask<Picked>((resolve) => ({ kind: 'select', ...list, resolve })),
      // a terminal editor gets the terminal (raw mode off, redrawn after); a windowed one is waited for
      edit: (text) =>
        editText(text, this.texts, {
          terminal: this.screen.suspend,
          waiting: (line) => this.screen.write([paint(line, 'dim')]),
        }),
    };
  }
}

/**
 * The root: writes the log's new lines; at the bottom of the terminal, the status rows (`StatusView`) with what is
 * typed in their middle — the input line's message, or the form's prompt — and the rule with the keys under them (the
 * input line's, or the form's); catches Ctrl+C. A resize redraws the screen: the latest log lines and the area (a
 * terminal reflows what Ink drew at the old width, and Ink's erase by row count would leave pieces).
 */
export function Shell({ screen }: { screen: Screen }): ReactElement {
  useSyncExternalStore(screen.subscribe, screen.snapshot);
  const out = useStdout().stdout as NodeJS.WriteStream;
  const area = useRef<DOMElement>(null);
  const columns = columnsOf(out);
  const rows = out.rows; // none in tests: not pinned
  const lines = screen.take();
  if (rows) screen.settle(lines, columns, rows);
  useLogLines(screen, lines, rows);
  useAreaHeight(screen, area, rows);
  useTerminalHandover(screen);
  useResizeRedraw(screen, out);
  useInput((input, key) => {
    if (key.ctrl && input === 'c') screen.interrupt();
    if (key.ctrl && input === EDITOR_KEY) screen.onEditor?.(); // a form's too: look at the code before answering
  });
  const [keys, setKeys] = useState<readonly string[] | null>(null); // the form's, for the bottom rule
  const editor = screen.onEditor !== null && screen.editorReady();
  let body: ReactElement | null = null;
  if (screen.prompt) {
    body = (
      <Keys.Provider value={setKeys}>
        <StatusView status={screen.status} columns={columns} asking>
          <PromptView key={screen.promptId} prompt={screen.prompt} />
        </StatusView>
        <Text>{keyRule([...(keys ?? []), ...editorKey(editor)], columns)}</Text>
      </Keys.Provider>
    );
  } else if (screen.dispatcher !== null) {
    body = (
      <InputLine
        dispatcher={screen.dispatcher}
        node={screen.status.node}
        onThinking={() => screen.toggleThinking()}
        editor={editor}
      >
        {(message) => (
          <StatusView status={screen.status} columns={columns}>
            {message}
          </StatusView>
        )}
      </InputLine>
    );
  }
  return (
    <Attaching.Provider value={screen.attacher}>
      <Box flexDirection="column" minHeight={screen.floor ?? 0} justifyContent="flex-end">
        <Box ref={area} flexDirection="column">
          {body}
        </Box>
      </Box>
    </Attaching.Provider>
  );
}

/**
 * The log's new lines written above the area — after the frame with the lowered floor is out (Ink throttles its
 * renders): Ink redraws that frame under the lines, so they fill the rows it gave up and the bottom stays put. On every
 * render (no deps): each one takes the lines written since the last.
 */
function useLogLines(screen: Screen, lines: readonly string[], rows: number | undefined): void {
  const { write } = useStdout();
  const { waitUntilRenderFlush } = useApp();
  useEffect(() => {
    if (!lines.length) return;
    const data = `${lines.join('\n')}\n`;
    const flush = () => {
      write(data);
      screen.batch?.release();
    };
    if (rows) void waitUntilRenderFlush().then(flush);
    else flush(); // not pinned (a test's stdout, which never confirms a write)
  });
}

/** The area's height as drawn, for the floor to grow to (on every render: its rows change with any of them). */
function useAreaHeight(screen: Screen, area: RefObject<DOMElement | null>, rows: number | undefined): void {
  useEffect(() => {
    if (rows && area.current) screen.grow(measureElement(area.current).height, rows);
  });
}

/** How a terminal editor gets the terminal (`screen.suspend`): Ink's raw mode off while it runs. */
function useTerminalHandover(screen: Screen): void {
  const { suspendTerminal } = useApp();
  useEffect(() => {
    screen.suspend = suspendTerminal;
    return () => void (screen.suspend = null);
  }, [screen, suspendTerminal]);
}

/**
 * After Ink's own resize render: the screen cleared from its top, the latest log lines over the area (what
 * `Screen.resized` hands over, the floor clamped to the new height).
 */
function useResizeRedraw(screen: Screen, out: NodeJS.WriteStream): void {
  const { write } = useStdout();
  useEffect(() => {
    if (typeof out.on !== 'function') return;
    let timer: NodeJS.Timeout | undefined;
    const redraw = () =>
      screen.resized(rowsOf(out), columnsOf(out), (tail) =>
        write(`${CLEAR_SCREEN}${HIDE_CURSOR}${tail.length ? `${tail.join('\n')}\n` : ''}`),
      );
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(redraw, RESIZE_DEBOUNCE_MS);
    };
    out.on('resize', later);
    return () => {
      clearTimeout(timer);
      out.off('resize', later);
    };
  }, [out, write, screen]);
}

/**
 * The status rows: the agents' rows, then what is typed (`children`: a message, a form's prompt — the agents' rows go
 * up as it grows), then the run's stages (a row or a few; a thin rule when the flow has none or they don't fit) and
 * the status line, which stay put; it ticks while agents work (not while a form is asked — `asking` — or the run is
 * paused). Under it, the bottom rule with the keys (the form's, or the input line's).
 */
function StatusView({
  status,
  columns,
  asking = false,
  children,
}: {
  status: StatusLine;
  columns: number;
  asking?: boolean;
  children?: ReactNode;
}): ReactElement {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const timer = setInterval(tick, STATUS_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const line = paint('─'.repeat(columns), 'gray');
  const rail = status.rail.render(columns, asking || status.paused);
  return (
    <Box flexDirection="column">
      {status.rows(columns).map((row, i) => (
        <Text key={i}>{row}</Text>
      ))}
      {children}
      {(rail.length ? rail : [line]).map((row, i) => (
        <Text key={`rail${i}`}>{row}</Text>
      ))}
      <Text>{status.render(columns, undefined, asking)}</Text>
    </Box>
  );
}
