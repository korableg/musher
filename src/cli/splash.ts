/**
 * `musher run`'s splash: a phase of its own before the Ink view, the scene (`splash_scene.ts`) written straight to
 * stdout — as Ink's `<Text>` rows a frame this size would block the event loop for tens of milliseconds. Two parts.
 * `ScenePlayer` puts the scene on the terminal — the frames on a timer, never more than one being written, the keys
 * read in raw mode, a resize, the process's exit — and knows nothing of views: it says when the scene is over and
 * whether the real view opens now. `SplashView` is the `View` in front of the real one: the run starts as ever and is
 * given its signal; what it shows meanwhile is held — its events, lines, a form's question, its other calls —, and the
 * scene plays until it has played its minimum and there is something to show. Then it shrinks into the plaque, the
 * screen is cleared, the real view opens: the plaque with the run's passport is its first log lines, the held calls
 * follow in their order, and from then on everything goes to it. Any key skips the scene at once (Ctrl+C stops the run
 * too), as do a resize, `close()` and an abort. Should the real view fail to open, nothing the run said is lost: its
 * lines are written plainly, its questions and `close()` get the error.
 */

import type { Readable, Writable } from 'node:stream';
import type { FlowEvent } from '../core/events.ts';
import { deferred } from '../core/queue.ts';
import type { Answer, FormRequest } from '../flow/form.ts';
import {
  CLEAR_LINE,
  CLEAR_LINE_LEFT,
  CLEAR_LINE_RIGHT,
  CLEAR_SCREEN,
  CURSOR_HOME,
  cursorAt,
  fit,
  HIDE_CURSOR,
  paint,
  RESET,
  SHOW_CURSOR,
  SYNC_BEGIN,
  SYNC_END,
  width,
} from './ansi.ts';
import type { Desk } from './compose.ts';
import type { Dispatcher } from './dispatch.ts';
import type { View } from './session.ts';
import { collapseRows, easeOut, plaqueRows, plaqueWidth, sceneRows, sceneSize, type Size } from './splash_scene.ts';
import { columnsOf, dryRunBadge, fields, home, rowsOf } from './text.ts';
import { VERSION } from './version.ts';

const MINIMUM_S = 2.4; // the scene plays at least this long, unless it is skipped
const COLLAPSE_S = 0.55; // the scene shrinking into the plaque
const TICK_MS = 40;
const HINT = 'Enter — пропустить';
const PASSPORT_MIN = 16; // columns the passport needs right of the plaque, else none: cut shorter, it says nothing
const CTRL_C = '\x03';

/** The keys' stream: the terminal's stdin, read in raw mode the way Ink reads it (`readable`, `read()`). */
export type KeyInput = Readable & {
  isRaw?: boolean;
  setRawMode?: (on: boolean) => unknown;
  ref?: () => unknown;
  unref?: () => unknown;
};

/** Where the scene is drawn: the terminal's stdout, its size (`resize` when it changes). */
export type SceneOutput = Writable & { columns?: number; rows?: number };

/**
 * What the plaque's passport says: the scenario (its directory's name), whether the run is a dry run, its repo. The
 * mode comes from the settings, not from `showDryRun()`: a key can end the scene before the session tells the view.
 */
export interface Passport {
  scenario: string;
  dryRun: boolean;
  repo: string;
}

/** Time in milliseconds and a timer: the real ones, or a test's. */
export interface Clock {
  now(): number;
  /** `tick` every `ms`; the function returned stops it. */
  every(ms: number, tick: () => void): () => void;
}

const REAL_CLOCK: Clock = {
  now: () => performance.now(),
  every: (ms, tick) => {
    const timer = setInterval(tick, ms);
    timer.unref(); // the scene keeps no process up: the run does
    return () => clearInterval(timer);
  },
};

interface ScenePlayerOptions {
  stdin: KeyInput;
  stdout: SceneOutput;
  clock: Clock;
  /** Whether something to show has come: the scene collapses once it has played its minimum and this holds. */
  showing: () => boolean;
  /** Ctrl+C typed in the scene: the run stopped. */
  interrupt: () => void;
  /**
   * The scene is over, the screen cleared. `reveal`: the real view opens now, and raw mode is left on for it — no key
   * echoed in between — until `handedOver` or `takeBack`; else raw mode is given back at once.
   */
  ended: (reveal: boolean) => void;
}

/**
 * The scene on the terminal, from its first frame to the cleared screen: a frame a tick (time-based) — none while the
 * last one is still being written —, the keys read in raw mode, a resize, the process's exit. Any key, a resize or a
 * failure of its own skips it: the scene is only a picture, nothing in it throws. What it takes is given back on every
 * way out.
 */
class ScenePlayer {
  private readonly began: number; // the clock's ms when the scene began
  private phase: 'scene' | 'collapse' | 'over' = 'scene';
  private frozenAt = 0;
  private wasRaw = false;
  private writing = false; // a frame given to stdout and not written out yet: `write`'s callback clears it
  private untick: () => void = () => {};

  constructor(private readonly opts: ScenePlayerOptions) {
    this.began = opts.clock.now();
  }

  /** The scene's time the collapse and the plaque are drawn at (s): when it began to collapse, or ended. */
  get frozen(): number {
    return this.frozenAt;
  }

  get playing(): boolean {
    return this.phase !== 'over';
  }

  /** The screen scrolled out of the way, the cursor hidden, the keys read, the first frame out. */
  start(): void {
    const { stdin, stdout } = this.opts;
    try {
      // what is on the screen scrolled up out of the way: nothing of the developer's is drawn over
      stdout.write(`${HIDE_CURSOR}${'\n'.repeat(Math.max(this.window().rows - 1, 0))}`);
      this.wasRaw = stdin.isRaw ?? false;
      stdin.ref?.();
      stdin.setRawMode?.(true);
      stdin.addListener('readable', this.keys);
      stdout.on('resize', this.skip);
      process.on('exit', this.exited);
      this.untick = this.opts.clock.every(TICK_MS, this.tick);
    } catch {
      return this.skip(); // the scene is only a picture: the run's view goes on without it
    }
    this.tick();
  }

  /** The scene over at once by its owner (`close()`, an abort): the real view opens now if something to show came. */
  cut(): void {
    this.end(this.opts.showing());
  }

  /** The real view opened and took the keys: Ink sets raw mode itself, and gives it back when it exits. */
  handedOver(): void {
    quietly(() => process.off('exit', this.exited));
  }

  /** The real view failed to open: raw mode as it was before the scene, the cursor shown. */
  takeBack(): void {
    this.giveBackKeys();
    quietly(() => this.opts.stdout.write(SHOW_CURSOR));
  }

  /** Every key read at once, none left for the real view: any skips the scene, Ctrl+C stops the run too. */
  private readonly keys = (): void => {
    const { stdin } = this.opts;
    let typed = '';
    for (let chunk: string | Buffer | null = stdin.read(); chunk !== null; chunk = stdin.read()) typed += String(chunk);
    if (!typed) return;
    this.skip();
    if (typed.includes(CTRL_C)) this.opts.interrupt();
  };

  /** A key, a resize (its frames are for the old size), a failure, the collapse played out: the real view opens now. */
  private readonly skip = (): void => this.end(true);

  /**
   * The process ends with the scene on, or before the real view took the keys (a crash): raw mode and the cursor given
   * back all the same, the screen not cleared (what the crash printed stays).
   */
  private readonly exited = (): void => {
    if (this.phase !== 'over') this.halt();
    this.phase = 'over';
    this.giveBackKeys();
    quietly(() => this.opts.stdout.write(`${RESET}${SHOW_CURSOR}\n`));
  };

  private readonly tick = (): void => {
    if (this.phase === 'over') return;
    try {
      const t = this.seconds();
      if (this.phase === 'scene' && t >= MINIMUM_S && this.opts.showing()) {
        this.phase = 'collapse';
        this.frozenAt = t;
      }
      const progress = this.phase === 'collapse' ? (t - this.frozenAt) / COLLAPSE_S : 0;
      if (progress >= 1) return this.skip();
      if (this.writing) return; // the terminal hasn't taken the last frame: this one is dropped, none queued behind it
      if (this.phase === 'collapse') this.drawCollapse(progress);
      else this.draw(t);
    } catch {
      this.skip(); // the scene is only a picture: the run's view goes on without it
    }
  };

  private seconds(): number {
    return (this.opts.clock.now() - this.began) / 1000;
  }

  private window(): Size {
    return { columns: columnsOf(this.opts.stdout), rows: rowsOf(this.opts.stdout) };
  }

  /** The scene at `t`, centred in the window over the hint. */
  private draw(t: number): void {
    const window = this.window();
    const canvas = sceneSize(window.columns, window.rows - 1);
    const at = centred(window, canvas);
    this.frame(sceneRows(canvas.columns, canvas.rows, t), canvas.columns, at.left, at.top);
  }

  /** The collapse, `progress` of the way: the frame shrinks toward the window's corner, where the plaque is printed. */
  private drawCollapse(progress: number): void {
    const window = this.window();
    const canvas = sceneSize(window.columns, window.rows - 1);
    const lines = collapseRows(canvas.columns, canvas.rows, this.frozenAt, progress);
    const at = centred(window, canvas);
    const rest = 1 - easeOut(progress);
    this.frame(lines, width(lines[0] ?? ''), Math.round(at.left * rest), Math.round(at.top * rest));
  }

  /**
   * One frame as one synchronized write: `lines` (`wide` cells each) with their top left corner at `left`, `top`, each
   * row addressed on its own (no newline: nothing scrolls); the window's other rows cleared; the hint on its last row.
   * Until the terminal has taken it (`write`'s callback), the ticks draw nothing: a slow terminal gets fewer frames,
   * never a queue of them.
   */
  private frame(lines: readonly string[], wide: number, left: number, top: number): void {
    const { columns, rows } = this.window();
    let data = `${SYNC_BEGIN}${CURSOR_HOME}`;
    for (let row = 0; row < rows - 1; row++) {
      const line = lines[row - top];
      if (line === undefined) {
        data += `${cursorAt(row, 0)}${CLEAR_LINE}`;
        continue;
      }
      // erased left and right of the line, never under it: a line ending on the last column keeps its last cell
      const before = left > 0 ? CLEAR_LINE_LEFT : '';
      const after = left + wide < columns ? CLEAR_LINE_RIGHT : '';
      data += cursorAt(row, left) + before + line + after;
    }
    const hint = cursorAt(rows - 1, Math.max(Math.floor((columns - width(HINT)) / 2), 0));
    data += `${cursorAt(rows - 1, 0)}${CLEAR_LINE}${hint}${paint(HINT, 'dim')}${SYNC_END}`;
    this.writing = true;
    this.opts.stdout.write(data, () => {
      this.writing = false;
    });
  }

  /**
   * The scene over (no collapse unless it ran its course): the timer stopped, the keys' reader and the resize listener
   * gone, what was drawn cleared, the cursor shown; raw mode left on when the real view opens now (`reveal`), else
   * given back. A failure while stopping is swallowed.
   */
  private end(reveal: boolean): void {
    if (this.phase === 'over') return;
    if (this.phase === 'scene') this.frozenAt = this.seconds();
    this.phase = 'over';
    this.halt();
    quietly(() => this.opts.stdout.write(`${RESET}${CLEAR_SCREEN}${SHOW_CURSOR}`));
    if (!reveal) this.giveBackKeys();
    this.opts.ended(reveal);
  }

  /** What plays the scene stopped: the timer, the keys' reader (the stream unref'd, as Ink leaves it), the resize. */
  private halt(): void {
    const { stdin, stdout } = this.opts;
    quietly(
      () => this.untick(),
      () => stdin.removeListener('readable', this.keys),
      () => stdin.unref?.(),
      () => stdout.off('resize', this.skip),
    );
  }

  /** The keys given back to the terminal: raw mode as it was before the scene, the exit hook gone. */
  private giveBackKeys(): void {
    quietly(
      () => this.opts.stdin.setRawMode?.(this.wasRaw),
      () => process.off('exit', this.exited),
    );
  }
}

/** A call held while the scene plays (and while the real view opens). */
interface Held {
  /** What it does to the real view. */
  apply: (view: View) => void;
  /** Something to show (an event, lines, a question): the scene may end for it. */
  shows: boolean;
  /** Its lines (`print`, `refused`): written plainly should the real view fail to open. */
  lines?: readonly string[];
  /** A question's: the real view failed to open. */
  fail?: (error: unknown) => void;
}

/** How the real view's opening came out. */
type Opened = { view: View } | { error: unknown };

/**
 * Where `SplashView`'s calls go: held while the scene plays (and after it, until something to show opens the real view)
 * and while the real view opens; straight to it once it is open; its failure to open thrown at every call after it;
 * nowhere after `close()`.
 */
type Target =
  | { kind: 'holding'; calls: Held[] }
  | { kind: 'opening'; calls: Held[]; opened: Promise<Opened> }
  | { kind: 'open'; view: View }
  | { kind: 'failed'; error: unknown }
  | { kind: 'closed' };

export interface SplashOptions {
  stdin: KeyInput;
  stdout: SceneOutput;
  /** The real view, opened once the scene is over and there is something to show (or it was skipped). */
  realView: () => Promise<View>;
  passport: Passport;
  clock?: Clock;
}

export class SplashView implements Required<View> {
  private readonly controller = new AbortController();
  private readonly player: ScenePlayer;
  private target: Target = { kind: 'holding', calls: [] };

  private constructor(private readonly opts: SplashOptions) {
    this.player = new ScenePlayer({
      stdin: opts.stdin,
      stdout: opts.stdout,
      clock: opts.clock ?? REAL_CLOCK,
      showing: () => this.showing(),
      interrupt: () => this.controller.abort(),
      ended: (reveal) => {
        if (reveal) this.reveal();
      },
    });
    this.controller.signal.addEventListener('abort', () => this.player.cut(), { once: true });
  }

  /** The view in front of the real one, its scene started (`ScenePlayer.start`). */
  static open(opts: SplashOptions): SplashView {
    const view = new SplashView(opts);
    view.player.start();
    return view;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get columns(): number {
    return this.target.kind === 'open' ? this.target.view.columns : columnsOf(this.opts.stdout);
  }

  /** Stops the run (SIGINT): the signal aborted — through the real view's own once it is open (they are linked). */
  interrupt(): void {
    const target = this.target;
    if (target.kind === 'open' && target.view.interrupt) target.view.interrupt();
    else this.controller.abort();
  }

  event(e: FlowEvent): void {
    this.deliver({ apply: (view) => view.event(e), shows: true });
  }

  ask(form: FormRequest): Promise<Answer | null> {
    return this.later<Answer>((view) => view.ask(form));
  }

  refused(form: FormRequest, error: string): void {
    this.deliver({ apply: (view) => view.refused(form, error), shows: true, lines: [error] });
  }

  print(lines: readonly string[]): void {
    this.deliver({ apply: (view) => view.print(lines), shows: true, lines });
  }

  line(prompt: string): Promise<string | null> {
    return this.later<string>((view) => (view.line ? view.line(prompt) : Promise.resolve(null)));
  }

  live(dispatcher: Dispatcher | null): void {
    this.deliver({ apply: (view) => view.live(dispatcher), shows: false });
  }

  editor(open: () => void, ready: () => boolean): void {
    this.deliver({ apply: (view) => view.editor?.(open, ready), shows: false });
  }

  attachments(desk: Desk): void {
    this.deliver({ apply: (view) => view.attachments?.(desk), shows: false });
  }

  /** In its order among the held calls: the real view's dry-run line comes right after the plaque. */
  showDryRun(): void {
    this.deliver({ apply: (view) => view.showDryRun?.(), shows: false });
  }

  /**
   * The scene over at once; the real view closed — opened first only when something to show was held (an error's
   * lines, a summary): none is opened just to be closed. Its failure to open is thrown here, once the opening is over.
   * Calls after this one do nothing.
   */
  async close(): Promise<void> {
    if (this.target.kind === 'closed') return;
    this.player.cut(); // the real view opening now if something to show is held
    const last = this.target;
    this.target = { kind: 'closed' };
    const outcome = last.kind === 'opening' ? await last.opened : last;
    if ('error' in outcome) throw outcome.error;
    if ('view' in outcome) await outcome.view.close();
  }

  /** Whether something to show has come while the scene plays: one held. */
  private showing(): boolean {
    return this.target.kind === 'holding' && this.target.calls.some((call) => call.shows);
  }

  /** A call to the real view: straight to it once open, else held (something to show opens it if the scene is over). */
  private deliver(call: Held): void {
    const target = this.target;
    switch (target.kind) {
      case 'open':
        return call.apply(target.view);
      case 'failed':
        throw target.error;
      case 'closed':
        return;
      case 'opening':
        target.calls.push(call);
        return;
      case 'holding':
        target.calls.push(call);
        if (call.shows && !this.player.playing) this.reveal();
    }
  }

  /**
   * A call whose answer comes from the real view: the promise waits for it to open. The run stopped meanwhile (Ctrl+C
   * in the scene): no answer, null — what Ctrl+C on a form in Ink gives —, the question never shown. After `close()`:
   * null at once.
   */
  private later<T>(ask: (view: View) => Promise<T | null>): Promise<T | null> {
    if (this.target.kind === 'closed') return Promise.resolve(null);
    return new Promise<T | null>((resolve, reject) => {
      const apply = (view: View) => {
        if (this.controller.signal.aborted) resolve(null);
        else void ask(view).then(resolve, reject);
      };
      this.deliver({ apply, shows: true, fail: reject });
    });
  }

  /** The real view opening, once: the calls held go to it when it opens, those that come meanwhile too. */
  private reveal(): void {
    if (this.target.kind !== 'holding') return;
    const { calls } = this.target;
    const opened = deferred<Opened>();
    this.target = { kind: 'opening', calls, opened: opened.promise };
    void this.handOver(calls).then(opened.resolve, opened.reject);
  }

  /**
   * The real view opened: its signal linked to this one (the run was given this one: Ctrl+C in the real view must stop
   * it), the plaque printed as its first log lines, the held calls replayed in their order (a held question goes to
   * it). It failed to open: the terminal given back first, then the held lines written plainly, the held questions
   * refused with the error — nothing the run said is lost.
   */
  private async handOver(calls: readonly Held[]): Promise<Opened> {
    let view: View;
    try {
      view = await this.opts.realView();
    } catch (error) {
      this.player.takeBack();
      const lines = calls.flatMap((call) => call.lines ?? []);
      if (lines.length) this.opts.stdout.write(`${lines.join('\n')}\n`);
      for (const call of calls) call.fail?.(error);
      this.settle({ kind: 'failed', error });
      return { error };
    }
    this.player.handedOver();
    if (view.signal.aborted) this.controller.abort();
    else view.signal.addEventListener('abort', () => this.controller.abort(), { once: true });
    view.print(this.plaque(view.columns));
    for (const call of calls) call.apply(view);
    this.settle({ kind: 'open', view });
    return { view };
  }

  /** The opening's outcome as the target, unless `close()` came meanwhile. */
  private settle(next: Target): void {
    if (this.target.kind === 'opening') this.target = next;
  }

  /** The plaque as log lines: its rows, the run's passport right of the 2nd to the 5th (cut to the window). */
  private plaque(columns: number): string[] {
    const room = columns - plaqueWidth(columns) - 2;
    const passport = room >= PASSPORT_MIN ? passportLines(this.opts.passport) : [];
    return plaqueRows(columns, this.player.frozen).map((row, i) => {
      const text = passport[i - 1];
      return text === undefined ? row : `${row}  ${fit(text, room)}`;
    });
  }
}

/** The run's passport: musher and its version, then the scenario, a dry run's mode and the repo (home as `~`). */
function passportLines({ scenario, dryRun, repo }: Passport): string[] {
  const mode: Record<string, string> = dryRun ? { режим: dryRunBadge() } : {};
  return [
    `${paint('musher', 'bold')} ${paint(VERSION, 'dim')}`,
    ...fields({ сценарий: scenario, ...mode, репо: home(repo) }, ''),
  ];
}

/** Where a canvas sits centred in a window, over the window's last row (the hint's). */
function centred(window: Size, canvas: Size): { left: number; top: number } {
  return {
    left: Math.floor((window.columns - canvas.columns) / 2),
    top: Math.floor((window.rows - 1 - canvas.rows) / 2),
  };
}

/** Every step run, whichever fails, the failures swallowed: the scene is only a picture, its ending never throws. */
function quietly(...steps: readonly (() => unknown)[]): void {
  for (const step of steps) {
    try {
      step();
    } catch {
      // the rest is given back all the same
    }
  }
}
