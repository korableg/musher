/**
 * `run`'s splash (`splash.ts`) on a terminal in memory and a clock the test moves (no test waits for the scene): what
 * it holds while the scene plays and in what order the real view gets it, what ends the scene and what it gives back
 * (raw mode kept on into the real view), a frame at a time, a failure of the scene and of the real view's opening, the
 * one signal; and when it plays at all (`main.ts`'s `splashPlays`, `splashPassport`).
 */

import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { describe, expect, test } from 'bun:test';
import { splashPassport, splashPlays, type SplashWhen } from '../src/cli/main.ts';
import type { View } from '../src/cli/session.ts';
import { plaqueRows, plaqueWidth } from '../src/cli/splash_scene.ts';
import { SplashView, type Clock, type Passport } from '../src/cli/splash.ts';
import { VERSION } from '../src/cli/version.ts';
import { NodeStarted, RunStarted, type FlowEvent } from '../src/core/events.ts';
import type { Answer, FormRequest } from '../src/flow/form.ts';
import { FakeDesk } from './fake_desk.ts';
import { toy } from './toy.ts';

/** What the splash writes last when the scene ends: what it drew cleared, the cursor shown. */
const CLEARED = '\x1b[0m\x1b[H\x1b[J\x1b[?25h';

const FORM: FormRequest = {
  node: 'approve',
  title: 'Approve',
  blocks: [],
  questions: [],
  fields: [],
  choices: [],
  default: null,
};

const PASSPORT: Passport = { scenario: 'hello', dryRun: false, repo: '/work/demo' };

/** A clock the test moves: each `advance` runs the ticks once, at the new time. */
class FakeClock implements Clock {
  private ms = 0;
  private readonly ticks = new Set<() => void>();

  now(): number {
    return this.ms;
  }

  every(_ms: number, tick: () => void): () => void {
    this.ticks.add(tick);
    return () => void this.ticks.delete(tick);
  }

  advance(ms: number): void {
    this.ms += ms;
    // over a copy: a tick that ends the scene stops its own timer while the ticks run
    for (const tick of Array.from(this.ticks)) tick();
  }

  /** The ticks not stopped. */
  get running(): number {
    return this.ticks.size;
  }
}

/** The real view: what it is given, in order; its question answered when the test says; its own signal, as Ink's. */
class Recorder implements View {
  readonly calls: string[] = [];
  readonly printed: string[][] = [];
  closed = false;
  private readonly controller = new AbortController();
  private answer: (answer: Answer | null) => void = () => {};

  constructor(readonly columns: number) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  event(e: FlowEvent): void {
    this.calls.push(`event ${e.kind}`);
  }

  ask(form: FormRequest): Promise<Answer | null> {
    this.calls.push(`ask ${form.node}`);
    return new Promise((resolve) => {
      this.answer = resolve;
    });
  }

  reply(answer: Answer | null): void {
    this.answer(answer);
  }

  refused(_form: FormRequest, error: string): void {
    this.calls.push(`refused ${error}`);
  }

  print(lines: readonly string[]): void {
    this.calls.push(`print ${lines.length}`);
    this.printed.push([...lines]);
  }

  live(dispatcher: unknown): void {
    this.calls.push(dispatcher ? 'live' : 'live off');
  }

  editor(): void {
    this.calls.push('editor');
  }

  attachments(): void {
    this.calls.push('attachments');
  }

  showDryRun(): void {
    this.calls.push('dry-run');
  }

  interrupt(): void {
    this.controller.abort();
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

/**
 * A terminal's stdout in memory: every write kept as it is made; the terminal takes it (`write`'s callback) on the
 * next tick — while it lags (`lag()`), only at `catchUp()`. `broken`: its size can't be read any more.
 */
class Screenful extends Writable {
  readonly isTTY = true;
  readonly written: string[] = [];
  broken = false;
  private lagging: (() => void)[] | null = null;

  constructor(
    private readonly width: number,
    readonly rows: number,
  ) {
    super();
  }

  get columns(): number {
    if (this.broken) throw new Error('stdout: no size');
    return this.width;
  }

  override write(chunk: string, ...rest: unknown[]): boolean {
    this.written.push(chunk);
    const taken = rest.find((arg): arg is () => void => typeof arg === 'function');
    if (taken && this.lagging) this.lagging.push(taken);
    else if (taken) process.nextTick(taken);
    return true;
  }

  lag(): void {
    this.lagging ??= [];
  }

  catchUp(): void {
    const taken = this.lagging ?? [];
    this.lagging = null;
    for (const done of taken) done();
  }
}

/** A terminal's stdin in memory: keys written into it, its raw mode and refs recorded; `rawModeFails`: no raw mode. */
class Keyboard extends PassThrough {
  readonly isTTY = true;
  isRaw = false;
  refs = 0;
  rawModeFails = false;

  setRawMode(on: boolean): this {
    if (this.rawModeFails) throw new Error('setRawMode: EIO');
    this.isRaw = on;
    return this;
  }

  ref(): this {
    this.refs++;
    return this;
  }

  unref(): this {
    this.refs--;
    return this;
  }
}

interface SplashSetup {
  passport?: Passport;
  columns?: number;
  rows?: number;
  stdin?: Keyboard;
  /** The real view opens once this settles (Ink's module still loading). */
  opening?: Promise<void>;
  /** The real view fails to open with this. */
  failure?: Error;
}

/** A splash on a terminal in memory, a clock of the test's; the real views it opened. */
function splash({
  passport = PASSPORT,
  columns = 100,
  rows = 30,
  stdin = new Keyboard(),
  opening = Promise.resolve(),
  failure,
}: SplashSetup = {}) {
  const clock = new FakeClock();
  const stdout = new Screenful(columns, rows);
  const opened: Recorder[] = [];
  const view = SplashView.open({
    stdin,
    stdout,
    clock,
    passport,
    realView: async () => {
      await opening;
      if (failure) throw failure;
      const real = new Recorder(columns);
      opened.push(real);
      return real;
    },
  });
  return { view, clock, opened, stdin, stdout, written: stdout.written };
}

/** What is in flight settled: a key read, a frame taken, the real view opened. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('the scene', () => {
  test('the screen scrolled out of the way first; then a frame a tick, one synchronized write, the hint last', async () => {
    const s = splash();
    expect(s.written[0]).toBe(`\x1b[?25l${'\n'.repeat(29)}`);
    const frame = s.written[1] ?? '';
    expect(frame.startsWith('\x1b[?2026h\x1b[H')).toBe(true);
    expect(frame.endsWith('\x1b[?2026l')).toBe(true);
    expect(frame).toContain('\x1b[30;42H'); // the hint: the window's last row, centred
    expect(Bun.stripANSI(frame)).toEndWith('Enter — пропустить');
    expect(s.stdin.isRaw).toBe(true);
    await settled(); // the terminal took the frame
    s.clock.advance(40);
    expect(s.written).toHaveLength(3);
    await s.view.close();
  });

  test('a window larger than 200 by 61: the canvas centred in it, the rest cleared', async () => {
    const s = splash({ columns: 260, rows: 70 });
    const frame = s.written[1] ?? '';
    expect(frame).toContain('\x1b[1;1H\x1b[2K'); // above it
    expect(frame).toContain('\x1b[5;31H\x1b[1K'); // its first row: 30 columns in, 4 rows down
    expect(frame).toContain('\x1b[64;31H\x1b[1K'); // its 60th
    expect(frame).toContain('\x1b[65;1H\x1b[2K'); // below it
    await s.view.close();
  });

  test('one frame in flight at most: until the terminal has taken a frame the ticks draw nothing, none is queued', async () => {
    const s = splash();
    await settled();
    s.stdout.lag();
    s.clock.advance(40); // a frame written, not taken yet
    const frames = s.written.length;
    for (let i = 0; i < 5; i++) s.clock.advance(40);
    await settled();
    expect(s.written).toHaveLength(frames);
    s.stdout.catchUp();
    await settled();
    s.clock.advance(40);
    expect(s.written).toHaveLength(frames + 1);
    await s.view.close();
  });

  test('a frame still in flight holds nothing up: the collapse is timed, the scene ends on time', async () => {
    const s = splash();
    s.stdout.lag();
    s.view.print(['x']);
    s.clock.advance(2500); // the collapse begins
    s.clock.advance(600); // and is over
    await settled();
    expect(s.opened).toHaveLength(1);
    expect(s.written.at(-1)).toBe(CLEARED);
    s.stdout.catchUp();
    await s.view.close();
  });
});

test('what comes while the scene plays waits: the plaque first, then the held calls in their order, then the question', async () => {
  const s = splash();
  s.view.editor(
    () => {},
    () => false,
  );
  s.view.attachments(new FakeDesk());
  s.view.showDryRun();
  s.view.live(null);
  s.view.event(new RunStarted('r1', 'main', false));
  s.view.event(new NodeStarted('plan'));
  s.view.print(['a line']);
  s.view.refused(FORM, 'no');
  let answer: Answer | null | undefined;
  const asked = s.view.ask(FORM).then((given) => {
    answer = given;
  });
  s.clock.advance(1000);
  await settled();
  expect(s.opened).toHaveLength(0); // its minimum not played yet
  s.clock.advance(1500); // 2.5 s, something to show: the collapse begins
  s.clock.advance(300);
  await settled();
  expect(s.opened).toHaveLength(0);
  s.clock.advance(300); // the collapse played
  await settled();
  const [real] = s.opened;
  expect(real?.calls).toEqual([
    'print 6',
    'editor',
    'attachments',
    'dry-run',
    'live off',
    'event run_started',
    'event node_started',
    'print 1',
    'refused no',
    'ask approve',
  ]);
  expect(real?.printed[0]?.[0]).toBe(plaqueRows(100, 2.5)[0]); // the plaque as the collapse ended: frozen at 2.5 s
  expect(answer).toBeUndefined();
  real?.reply({ choice: 'ok' });
  await asked;
  expect(answer).toEqual({ choice: 'ok' });
  s.view.print(['after']); // from now on, straight through
  expect(real?.calls.at(-1)).toBe('print 1');
  expect(s.clock.running).toBe(0);
  await s.view.close();
  expect(real?.closed).toBe(true);
});

test("the plaque's passport, right of its 2nd to 5th rows: musher and its version, the scenario, the mode, the repo", async () => {
  const repo = join(homedir(), 'work', 'demo');
  const s = splash({ passport: { scenario: 'hello', dryRun: true, repo } });
  s.stdin.write(' ');
  await settled();
  const passport = (s.opened[0]?.printed[0] ?? []).map((line) => Bun.stripANSI(line).slice(plaqueWidth(100)));
  expect(passport).toEqual([
    '',
    `  musher ${VERSION}`,
    '  сценарий  hello',
    '  режим     dry-run',
    '  репо      ~/work/demo',
    '',
  ]);
  await s.view.close();

  const live = splash();
  live.stdin.write(' ');
  await settled();
  const rows = (live.opened[0]?.printed[0] ?? []).map((line) => Bun.stripANSI(line).slice(plaqueWidth(100)));
  expect(rows).toEqual(['', `  musher ${VERSION}`, '  сценарий  hello', '  репо      /work/demo', '', '']);
  await live.view.close();

  const narrow = splash({ columns: 80, rows: 24 }); // 4 columns right of the plaque: no passport
  narrow.stdin.write(' ');
  await settled();
  expect((narrow.opened[0]?.printed[0] ?? []).map((line) => Bun.stripANSI(line))).toEqual(
    Array<string>(6).fill('▀'.repeat(plaqueWidth(80))),
  );
  await narrow.view.close();
});

describe('what ends the scene, and what it gives back', () => {
  test('a key, at once: no collapse, the real view opened; the key taken, the next one left for the real view', async () => {
    const exits = process.listenerCount('exit');
    const s = splash();
    s.clock.advance(500);
    s.stdin.write('\r');
    await settled();
    expect(s.opened).toHaveLength(1);
    expect(s.opened[0]?.calls).toEqual(['print 6']);
    expect(s.opened[0]?.printed[0]?.[0]).toBe(plaqueRows(100, 0.5)[0]); // the plaque at the moment it was skipped
    expect(s.clock.running).toBe(0);
    expect(s.stdin.listenerCount('readable')).toBe(0);
    expect(s.stdin.isRaw).toBe(true); // left on for the real view: no key echoed while it opens
    expect(s.stdin.refs).toBe(0);
    expect(s.stdout.listenerCount('resize')).toBe(0);
    expect(process.listenerCount('exit')).toBe(exits); // the real view has the keys now
    expect(s.written.at(-1)).toBe(CLEARED);
    expect(s.view.signal.aborted).toBe(false);
    expect(s.stdin.readableLength).toBe(0); // the Enter that skipped reaches no form
    s.stdin.write('x');
    await settled();
    expect(String(s.stdin.read())).toBe('x'); // a key after the scene waits in the stream for Ink
    await s.view.close();
  });

  test('Ctrl+C: the scene over at once and the run stopped — the signal aborted', async () => {
    const s = splash();
    s.stdin.write('\x03');
    await settled();
    expect(s.view.signal.aborted).toBe(true);
    expect(s.opened).toHaveLength(1);
    expect(s.clock.running).toBe(0);
    expect(s.stdin.isRaw).toBe(true); // the real view's to give back
    await s.view.close();
  });

  test('Ctrl+C with a question held: no answer (null), as Ctrl+C on a form in Ink gives; the form never shown', async () => {
    const s = splash();
    s.view.event(new NodeStarted('approve'));
    const asked = s.view.ask(FORM);
    s.stdin.write('\x03');
    await settled();
    expect(await asked).toBeNull();
    expect(s.opened[0]?.calls).toEqual(['print 6', 'event node_started']);
    await s.view.close();
  });

  test('a resize, at once: no collapse', async () => {
    const s = splash();
    s.view.event(new NodeStarted('plan'));
    s.stdout.emit('resize');
    await settled();
    expect(s.opened[0]?.calls).toEqual(['print 6', 'event node_started']);
    expect(s.clock.running).toBe(0);
    expect(s.written.at(-1)).toBe(CLEARED);
    await s.view.close();
  });

  test('close() while it plays, nothing to show held: everything given back, no real view opened just to close it', async () => {
    const exits = process.listenerCount('exit');
    const s = splash();
    expect(process.listenerCount('exit')).toBe(exits + 1); // a crash would give the terminal back too
    s.view.live(null);
    s.view.showDryRun();
    s.clock.advance(300);
    await s.view.close();
    await settled();
    expect(s.opened).toHaveLength(0);
    expect(s.clock.running).toBe(0);
    expect(s.stdin.listenerCount('readable')).toBe(0);
    expect(s.stdin.isRaw).toBe(false);
    expect(s.stdin.refs).toBe(0);
    expect(s.stdout.listenerCount('resize')).toBe(0);
    expect(process.listenerCount('exit')).toBe(exits);
    expect(s.written.at(-1)).toBe(CLEARED);
  });

  test('close() with lines held (an error, a summary): they still reach the terminal, the real view closed after', async () => {
    const s = splash();
    s.view.print(['✗ Ошибка: boom']);
    await s.view.close();
    expect(s.opened[0]?.calls).toEqual(['print 6', 'print 1']);
    expect(s.opened[0]?.closed).toBe(true);
    expect(s.clock.running).toBe(0);
  });

  test('a call after close() does nothing: no real view opened that nobody would close; a question gets null', async () => {
    const s = splash();
    await s.view.close();
    s.view.print(['late']);
    s.view.event(new NodeStarted('plan'));
    expect(await s.view.ask(FORM)).toBeNull();
    await settled();
    expect(s.opened).toHaveLength(0);
  });

  test('an abort (SIGINT): the scene over at once, the signal aborted, no real view until something comes to show', async () => {
    const s = splash();
    s.view.interrupt();
    expect(s.view.signal.aborted).toBe(true);
    expect(s.clock.running).toBe(0);
    expect(s.stdin.listenerCount('readable')).toBe(0);
    expect(s.stdin.isRaw).toBe(false); // no real view yet: nobody to leave it to
    expect(s.written.at(-1)).toBe(CLEARED);
    s.view.live(null);
    await settled();
    expect(s.opened).toHaveLength(0);
    s.view.print(['Прервано.']);
    await settled();
    expect(s.opened[0]?.calls).toEqual(['print 6', 'live off', 'print 1']);
    await s.view.close();
    expect(s.opened[0]?.closed).toBe(true);
  });

  test('the process exiting mid-scene (a crash): raw mode and the cursor given back, what it printed left on screen', async () => {
    const s = splash();
    const exited = process.listeners('exit').at(-1); // the splash's, added last
    exited?.(1);
    expect(s.stdin.isRaw).toBe(false);
    expect(s.clock.running).toBe(0);
    expect(s.written.at(-1)).toBe('\x1b[0m\x1b[?25h\n');
    expect(process.listeners('exit')).not.toContain(exited);
    await s.view.close();
    expect(s.opened).toHaveLength(0);
  });

  test('nothing to show by its minimum: it plays on until something comes, then collapses', async () => {
    const s = splash();
    s.view.showDryRun();
    s.view.live(null);
    for (let i = 0; i < 10; i++) s.clock.advance(500);
    await settled();
    expect(s.opened).toHaveLength(0);
    expect(s.clock.running).toBe(1);
    s.view.event(new NodeStarted('plan'));
    s.clock.advance(40); // the collapse begins
    await settled();
    expect(s.opened).toHaveLength(0);
    s.clock.advance(600);
    await settled();
    expect(s.opened[0]?.calls).toEqual(['print 6', 'dry-run', 'live off', 'event node_started']);
    await s.view.close();
  });
});

describe('raw mode from the scene into the real view', () => {
  test("stays on while the real view opens (a key waits in the stream, unechoed), then is the real view's", async () => {
    const exits = process.listenerCount('exit');
    const loading = Promise.withResolvers<void>();
    const s = splash({ opening: loading.promise });
    s.stdin.write('\r');
    await settled();
    expect(s.opened).toHaveLength(0); // still opening
    expect(s.stdin.isRaw).toBe(true);
    expect(s.stdin.listenerCount('readable')).toBe(0);
    expect(s.stdin.refs).toBe(0);
    expect(process.listenerCount('exit')).toBe(exits + 1); // a crash now still gives raw mode back
    loading.resolve();
    await settled();
    expect(s.opened).toHaveLength(1);
    expect(s.stdin.isRaw).toBe(true); // the real view's now: Ink gives it back when it exits
    expect(process.listenerCount('exit')).toBe(exits);
    await s.view.close();
  });

  test('the process exiting while the real view opens: raw mode and the cursor given back', async () => {
    const s = splash({ opening: new Promise<void>(() => {}) });
    s.stdin.write('\r');
    await settled();
    const exited = process.listeners('exit').at(-1); // the splash's, still there
    exited?.(1);
    expect(s.stdin.isRaw).toBe(false);
    expect(s.written.at(-1)).toBe('\x1b[0m\x1b[?25h\n');
    expect(process.listeners('exit')).not.toContain(exited);
  });
});

describe('the real view failing to open: nothing the run said is lost', () => {
  test('at close(): the terminal given back first, then the held lines written plainly; the question and close() get the error', async () => {
    const failure = new Error('ink: не загрузился');
    const exits = process.listenerCount('exit');
    const s = splash({ failure });
    s.view.event(new NodeStarted('plan'));
    s.view.print(['✗ Ошибка: boom', '  подробности']);
    s.view.refused(FORM, 'не подходит');
    const asked = s.view.ask(FORM).catch((error: unknown) => error);
    s.clock.advance(300);
    await expect(s.view.close()).rejects.toBe(failure);
    expect(await asked).toBe(failure);
    expect(s.written.slice(-3)).toEqual([CLEARED, '\x1b[?25h', '✗ Ошибка: boom\n  подробности\nне подходит\n']);
    expect(s.stdin.isRaw).toBe(false);
    expect(s.stdin.refs).toBe(0);
    expect(process.listenerCount('exit')).toBe(exits);
    expect(s.clock.running).toBe(0);
    expect(s.opened).toHaveLength(0);
  });

  test('on a key: raw mode given back; every call after throws the error, close() too; after close(), nothing', async () => {
    const failure = new Error('ink: не загрузился');
    const s = splash({ failure });
    s.stdin.write('\r');
    await settled();
    expect(s.stdin.isRaw).toBe(false);
    expect(s.written.at(-1)).toBe('\x1b[?25h');
    expect(() => s.view.print(['later'])).toThrow(failure);
    await expect(s.view.ask(FORM)).rejects.toBe(failure);
    await expect(s.view.close()).rejects.toBe(failure);
    expect(() => s.view.print(['after close'])).not.toThrow(); // closed wins: a call after close() does nothing
    await s.view.close(); // once only
  });
});

describe('a failure of the scene itself: only a picture, the run goes on without it', () => {
  test('while starting (no raw mode): nothing thrown, the scene skipped, the real view opened', async () => {
    const stdin = new Keyboard();
    stdin.rawModeFails = true;
    const s = splash({ stdin });
    await settled();
    expect(s.opened[0]?.calls).toEqual(['print 6']);
    expect(s.clock.running).toBe(0);
    expect(s.stdin.listenerCount('readable')).toBe(0);
    expect(s.stdin.refs).toBe(0);
    expect(s.written.at(-1)).toBe(CLEARED);
    await s.view.close();
  });

  test('while drawing a frame: nothing thrown out of the tick, the scene skipped, the real view opened', async () => {
    const s = splash();
    await settled(); // the first frame taken
    s.stdout.broken = true;
    s.clock.advance(40);
    await settled();
    expect(s.opened[0]?.calls).toEqual(['print 6']);
    expect(s.clock.running).toBe(0);
    expect(s.written.at(-1)).toBe(CLEARED);
    await s.view.close();
  });
});

describe('one signal for the run', () => {
  test("the real view's own (Ctrl+C in Ink) aborts the one the run was given while the scene played", async () => {
    const s = splash();
    const signal = s.view.signal; // the engine's, from before the scene ended
    s.stdin.write('\r');
    await settled();
    const real = s.opened[0];
    expect(real?.signal).not.toBe(signal); // Ink's own: it knows nothing of the splash
    real?.interrupt();
    expect(signal.aborted).toBe(true);
    await s.view.close();
  });

  test("SIGINT once the real view is open: through it, its signal and the run's aborted", async () => {
    const s = splash();
    s.stdin.write('\r');
    await settled();
    s.view.interrupt();
    expect(s.opened[0]?.signal.aborted).toBe(true);
    expect(s.view.signal.aborted).toBe(true);
    await s.view.close();
  });
});

describe("when it plays: main.ts's splashPlays and splashPassport", () => {
  const PLAYS: SplashWhen = {
    interactive: true,
    splash: true,
    env: { COLORTERM: 'truecolor' },
    columns: 120,
    rows: 40,
  };

  test('in the Ink view of a truecolor terminal, a window of 80 by 24 at least', () => {
    expect(splashPlays(PLAYS)).toBe(true);
    expect(splashPlays({ ...PLAYS, env: { COLORTERM: '24bit' } })).toBe(true);
    expect(splashPlays({ ...PLAYS, columns: 80, rows: 24 })).toBe(true);
  });

  test('not turned off, truecolor, colours on, a big enough window, a terminal — each needed', () => {
    const off: Partial<SplashWhen>[] = [
      { splash: false }, // musher.yaml `splash: false`, MUSHER_SPLASH=off (`cliConfig`)
      { env: {} }, // the terminal doesn't say truecolor
      { env: { COLORTERM: '256color' } },
      { env: { COLORTERM: 'truecolor', NO_COLOR: '1' } },
      { columns: 79 },
      { rows: 23 },
      { columns: undefined, rows: undefined }, // no size known
      { interactive: false }, // not a terminal, or --jsonl
    ];
    for (const when of off) expect(splashPlays({ ...PLAYS, ...when })).toBe(false);
  });

  test('the passport only for a new run when it plays: the scenario its directory, the mode, the repo; never resume', () => {
    const t = toy(); // a dry run's settings
    expect(splashPassport({ repo: '/work/demo' }, t.settings, PLAYS)).toEqual({
      scenario: basename(t.settings.config.baseDir),
      dryRun: true,
      repo: '/work/demo',
    });
    expect(splashPassport(null, t.settings, PLAYS)).toBeNull(); // resume
    expect(splashPassport({ repo: '/work/demo' }, t.settings, { ...PLAYS, splash: false })).toBeNull();
  });
});
