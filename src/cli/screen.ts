/**
 * What the Ink view puts on the terminal, apart from React: the `Screen` the components read (the log's lines to
 * write, the prompt asked, the bottom area's floor), and Ink's stdout kept in line — its cursor hidden
 * (`hiddenCursor`), its writes for a batch of log lines gathered into one (`gathered`). What the components draw
 * changes through the `Screen`'s methods, which redraw them (`changed`).
 */

import { HIDE_CURSOR, SHOW_CURSOR, SYNC_BEGIN, SYNC_END, width } from './ansi.ts';
import type { Attacher } from './compose.ts';
import type { Dispatcher } from './dispatch.ts';
import type { Picked, SelectRequest } from './form.ts';
import { StatusLine } from './status_line.ts';

export type Prompt =
  | { kind: 'line'; label: string; initial: string; resolve: (text: string) => void }
  | { kind: 'multiline'; label: string; cancellable?: boolean; resolve: (text: string) => void }
  | ({ kind: 'select'; resolve: (picked: Picked) => void } & SelectRequest);

/** What the session puts on the screen; the components read it. */
export class Screen {
  readonly status = new StatusLine();
  prompt: Prompt | null = null;
  promptId = 0; // a new prompt, a new editor
  dispatcher: Dispatcher | null = null;
  thinking = false; // the agents' thinking in the log
  onThinking: ((on: boolean) => void) | null = null;
  /** Ctrl+O: the session opens the run's current worktree in the editor; `editorReady` — the run has one. */
  onEditor: (() => void) | null = null;
  editorReady: () => boolean = () => false;
  /** Holds the terminal's writes until the log's new lines are out with the frame made for them (`gathered`). */
  batch: { hold(): void; release(): void } | null = null;
  /** Hands the terminal to a child ($EDITOR) and redraws after it (Ink's `suspendTerminal`). */
  suspend: ((work: () => void | Promise<void>) => Promise<void>) | null = null;
  private attached: Attacher | null = null;
  private pinned: number | null = null;
  private pending: string[] = [];
  private recent: string[] = []; // the log's latest lines: redrawn after a resize
  private version = 0;
  private readonly listeners = new Set<() => void>();
  private cancel: (() => void) | null = null;

  constructor(readonly onInterrupt: () => void) {}

  /** Ctrl+V and dropped files in the inputs (null: nothing is attached). */
  get attacher(): Attacher | null {
    return this.attached;
  }

  /** Rows the bottom area takes at least, so it stays at the terminal's bottom (null: not pinned yet). */
  get floor(): number | null {
    return this.pinned;
  }

  /** The inputs take Ctrl+V and dropped files through `attacher`, and are drawn with it. */
  attach(attacher: Attacher | null): void {
    this.attached = attacher;
    this.changed();
  }

  /** The exit: the bottom area gives up its empty rows. */
  collapse(): void {
    this.pinned = 0;
    this.changed();
  }

  /**
   * The terminal resized to `rows`: the floor kept under its last row, the latest log lines that fit above the area
   * handed to `redraw` (it puts them on the cleared screen), then the components drawn again.
   */
  resized(rows: number, columns: number, redraw: (tail: string[]) => void): void {
    this.pinned = Math.min(this.pinned ?? rows - 1, rows - 1);
    redraw(this.tail(rows - 1 - this.pinned, columns));
    this.changed();
  }

  write(lines: readonly string[]): void {
    if (lines.length && !this.pending.length) this.batch?.hold(); // a new batch: its frame and lines go out together
    this.pending.push(...lines);
    this.recent.push(...lines);
    if (this.recent.length > RECENT) this.recent = this.recent.slice(-RECENT);
    this.changed();
  }

  /**
   * The bottom area after `lines` go into the log: the log takes their rows from the area's empty top, so its bottom
   * stays where it is. First, the whole screen but a row (a frame as tall as the screen makes Ink clear the screen).
   */
  settle(lines: readonly string[], columns: number, rows: number): void {
    const most = Math.max(rows - 1, 0);
    this.pinned = Math.min(Math.max((this.pinned ?? most) - physical(lines, columns), 0), most);
  }

  /** Content taller than the floor: the floor follows, so the area doesn't shrink upward when it gets shorter. */
  grow(height: number, rows: number): void {
    this.pinned = Math.min(Math.max(this.pinned ?? 0, height), Math.max(rows - 1, 0));
  }

  /** The latest log lines that fit in `rows` terminal rows. */
  tail(rows: number, columns: number): string[] {
    const lines: string[] = [];
    let used = 0;
    for (let i = this.recent.length - 1; i >= 0; i--) {
      const line = this.recent[i] ?? '';
      used += physical([line], columns);
      if (used > rows) break;
      lines.unshift(line);
    }
    return lines;
  }

  /** The lines not written yet. */
  take(): string[] {
    const lines = this.pending;
    this.pending = [];
    return lines;
  }

  ask(prompt: Prompt, cancel: () => void): void {
    this.prompt = prompt;
    this.promptId++;
    this.cancel = cancel;
    this.changed();
  }

  answered(): void {
    this.prompt = null;
    this.cancel = null;
    this.changed();
  }

  /** Ctrl-C: the form's prompt is dropped, the run stops. */
  interrupt(): void {
    this.cancel?.();
    this.answered();
    this.onInterrupt();
  }

  toggleThinking(): void {
    this.thinking = !this.thinking;
    this.onThinking?.(this.thinking);
    this.changed();
  }

  live(dispatcher: Dispatcher | null): void {
    this.dispatcher = dispatcher;
    if (dispatcher === null) this.status.idle();
    this.changed();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = (): number => this.version;

  changed(): void {
    this.version++;
    for (const listener of this.listeners) listener();
  }
}

const RECENT = 500;

/** Terminal rows the lines take at this width. */
function physical(lines: readonly string[], columns: number): number {
  return lines
    .flatMap((line) => line.split('\n'))
    .reduce((n, line) => n + Math.max(1, Math.ceil(width(line) / Math.max(columns, 1))), 0);
}

/**
 * Ink's stdout with its cursor kept hidden. Ink hides it once, at its first frame; a terminal that redraws its pane
 * from a snapshot (some do, coming back to a tab: the snapshot has no modes) shows it again, under the bottom area. So
 * every write while it is meant to be hidden hides it again, and so does a tick every second for a screen at rest (a
 * question waiting). Ink's own show — the typing cursor, the terminal handed to an editor, the exit — is kept.
 */
export function hiddenCursor(stdout: NodeJS.WriteStream): { stdout: NodeJS.WriteStream; stop: () => void } {
  let shown = false;
  const write = (chunk: unknown, ...rest: unknown[]): boolean => {
    if (typeof chunk === 'string') {
      const show = chunk.lastIndexOf(SHOW_CURSOR);
      const hide = chunk.lastIndexOf(HIDE_CURSOR);
      if (show >= 0 || hide >= 0) shown = show > hide;
      else if (!shown) chunk = HIDE_CURSOR + chunk;
    }
    return (stdout.write as (...args: unknown[]) => boolean)(chunk, ...rest);
  };
  const tick = setInterval(() => !shown && stdout.writable && stdout.write(HIDE_CURSOR), 1000);
  tick.unref();
  const proxy = new Proxy(stdout, {
    get(target, key) {
      if (key === 'write') return write;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { stdout: proxy, stop: () => clearInterval(tick) };
}

/**
 * Ink's stdout whose writes, while held, are gathered and written at once. A batch of log lines goes out in two of
 * Ink's writes — the frame with the floor lowered by their rows, then the lines with the frame redrawn under them — and
 * a terminal showing the first alone has the bottom area jump up and back. Held from the batch's arrival to its lines'
 * write (`hold`/`release` counted, a timeout flushes anyway), they reach the terminal as one synchronized update; Ink's
 * own synchronization marks inside are dropped.
 */
export function gathered(stdout: NodeJS.WriteStream): {
  stdout: NodeJS.WriteStream;
  hold: () => void;
  release: () => void;
  flush: () => void;
} {
  let held: string[] | null = null;
  let holds = 0;
  let timer: NodeJS.Timeout | undefined;
  const flush = () => {
    clearTimeout(timer);
    holds = 0;
    if (held === null) return;
    const data = held.join('');
    held = null;
    if (data && stdout.writable) stdout.write(SYNC_BEGIN + data + SYNC_END);
  };
  const write = (chunk: unknown, ...rest: unknown[]): boolean => {
    if (held !== null && typeof chunk === 'string') {
      held.push(chunk.replaceAll(SYNC_BEGIN, '').replaceAll(SYNC_END, ''));
      const done = rest.find((arg) => typeof arg === 'function') as (() => void) | undefined;
      if (done) setImmediate(done); // Ink waits for its writes (`waitUntilRenderFlush`)
      return true;
    }
    if (held !== null) flush();
    return (stdout.write as (...args: unknown[]) => boolean)(chunk, ...rest);
  };
  const proxy = new Proxy(stdout, {
    get(target, key) {
      if (key === 'write') return write;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const hold = () => {
    holds++;
    if (held !== null) return;
    held = [];
    timer = setTimeout(flush, 250);
    timer.unref();
  };
  const release = () => {
    holds = Math.max(holds - 1, 0);
    if (!holds) flush();
  };
  return { stdout: proxy, hold, release, flush };
}
