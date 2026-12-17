/**
 * The run's status in the terminal musher's UI runs in (not `--jsonl`: its stdout is the events): the tab's or
 * window's title, the progress bar, a desktop notification and the bell — escape sequences terminals agree on, none of
 * which moves the cursor. A client of the engine as any other: its events (`Engine.subscribe`) through a
 * `StatusTracker` of its own (`src/status/`); `status.terminal` of musher.yaml (`config.ts`) says which. A dry run's
 * title and notifications say `musher [dry-run]`: the tracker gets the engine's mode before the first
 * event. The states are said in `STATE_WORDS`, as `status` says them.
 */

import type { Engine } from '../engine/api.ts';
import { StatusTracker, type Change, type RunState, type StatusSnapshot } from '../status/index.ts';
import type { TerminalStatus } from './config.ts';
import { STATE_WORDS } from './text.ts';

type Notify = 'osc9' | 'osc777' | 'osc99';

interface TerminalOptions {
  /** OSC 2: the tab's or window's title, the terminal's own back at the end (xterm's title stack). */
  title: boolean;
  /** OSC 9;4: busy while working, paused while paused or waiting, error on a failure, cleared at the end. */
  progress: boolean;
  /** A desktop notification when it waits for an answer, fails or is done. */
  notify: Notify | null;
  /** BEL when it waits or fails: the terminal's "needs attention". */
  bell: boolean;
}

/** The options `status.terminal` asks for (null: `false`); `notify: auto` by the terminal `env` names. */
export function terminalOptions(
  config: TerminalStatus | false,
  env: Readonly<Record<string, string | undefined>>,
): TerminalOptions | null {
  if (config === false) return null;
  const notify = config.notify === 'auto' ? notifyFor(env) : config.notify || null;
  return { title: config.title, progress: config.progress, notify, bell: config.bell };
}

/** The engine's runs followed in the terminal from now on; `close()` stops that and restores the terminal's state. */
export function terminalStatus(
  engine: Engine,
  write: (data: string) => void,
  opts: TerminalOptions,
): { close(): Promise<void> } {
  const reporter = new TerminalReporter(write, opts);
  // the request is no part of what a terminal shows: none given
  const tracker = new StatusTracker('', {
    keyOf: (run) => engine.status({ id: run })?.key ?? null,
    dryRun: engine.settings.dryRun,
  });
  const unsubscribe = engine.subscribe((event) => {
    const changed = tracker.apply(event);
    if (changed) reporter.update(changed.status, changed.change);
  });
  return {
    async close() {
      unsubscribe();
      await reporter.close();
    },
  };
}

const OSC = '\x1b]';
const ST = '\x07';

/** What a terminal says of the run: each snapshot's changes written at once, the terminal's own state back at close. */
export class TerminalReporter {
  private title = '';
  private state: RunState | null = null;
  private pushed = false;

  constructor(
    private readonly write: (data: string) => void,
    private readonly opts: TerminalOptions,
  ) {}

  update(status: StatusSnapshot, change: Change): void {
    if (change === 'tool') return;
    let out = '';
    if (this.opts.title) {
      if (!this.pushed) out += '\x1b[22;2t'; // the terminal's own title kept, back at close
      this.pushed = true;
      const title = titleOf(status);
      if (title !== this.title) out += `${OSC}2;${clean(title)}${ST}`;
      this.title = title;
    }
    if (status.state !== this.state) {
      if (this.opts.progress) out += progress(status.state);
      const text = notice(status);
      if (this.opts.notify !== null && text !== null) out += notification(this.opts.notify, text);
      if (this.opts.bell && (status.state === 'waiting' || status.state === 'failed')) out += '\x07';
      this.state = status.state;
    }
    if (out) this.write(out);
  }

  async close(): Promise<void> {
    let out = '';
    if (this.opts.progress && this.state !== null) out += `${OSC}9;4;0;0${ST}`;
    if (this.pushed) out += '\x1b[23;2t';
    if (out) this.write(out);
  }
}

/** Who speaks in a title or a notification: `musher`, or `musher [dry-run]` for a dry run. */
function speaker(s: StatusSnapshot): string {
  return s.dry_run ? 'musher [dry-run]' : 'musher';
}

/**
 * The title: short, the state first — a tab shows only its start; a dry run says so in front of it. A run at work
 * has no word: the node it is at.
 */
export function titleOf(s: StatusSnapshot): string {
  const app = speaker(s);
  const item = s.loop?.item ? ` · ${s.loop.item}` : '';
  switch (s.state) {
    case 'working':
      return `${app} · ${s.node ?? s.flow ?? ''}${item}`;
    case 'paused':
      return `${app} ⏸ пауза · ${s.node ?? ''}${item}`;
    case 'waiting':
      return `${app} ⏸ ${STATE_WORDS.waiting} · ${s.node ?? ''}${item}`;
    case 'done':
      return s.ending === 'stopped'
        ? `${app} ⏹ ${STATE_WORDS.stopped} на ${s.node ?? ''}`
        : `${app} ✓ ${STATE_WORDS.done}`;
    case 'failed':
      return `${app} ✗ ${STATE_WORDS.failed} · ${s.node ?? ''}`;
    case 'interrupted':
      return `${app} ⏹ ${STATE_WORDS.interrupted} · ${s.node ?? ''}`;
  }
}

/**
 * A notification's text: `musher ждёт ответа: …`, `musher: готово`, `musher: остановлен на …`, `musher упал на …`
 * (`musher [dry-run] …` for a dry run); null: the state has none.
 */
function notice(s: StatusSnapshot): string | null {
  const app = speaker(s);
  switch (s.state) {
    case 'waiting':
      return `${app} ${STATE_WORDS.waiting}: ${s.question ?? s.node ?? ''}`.trim();
    case 'done':
      return s.ending === 'stopped'
        ? `${app}: ${STATE_WORDS.stopped} на ${s.node ?? '?'}`
        : `${app}: ${STATE_WORDS.done}`;
    case 'failed':
      return `${app} ${STATE_WORDS.failed} на ${s.node ?? '?'}: ${headline(s.error ?? '').slice(0, 160)}`;
    default:
      return null; // working, paused or interrupted: the developer is at it
  }
}

/**
 * An error in one line: its first; one that ends with a colon (`… doesn't fit its schema:`) with the reason, the next
 * line that says anything, after it.
 */
function headline(error: string): string {
  const [first = '', ...rest] = error.split('\n');
  const reason = first.trimEnd().endsWith(':') ? rest.find((line) => line.trim()) : undefined;
  return reason === undefined ? first : `${first.trimEnd()} ${reason.trim()}`;
}

/** The progress bar's state and percentage per run state: 0 clear, 2 error, 3 indeterminate (busy), 4 paused. */
const PROGRESS: Record<RunState, string> = {
  working: '3;0',
  paused: '4;100',
  waiting: '4;100',
  failed: '2;100',
  done: '0;0',
  interrupted: '0;0',
};

function progress(state: RunState): string {
  return `${OSC}9;4;${PROGRESS[state]}${ST}`;
}

function notification(kind: Notify, text: string): string {
  const body = clean(text);
  if (kind === 'osc777') return `${OSC}777;notify;musher;${body.replaceAll(';', ',')}${ST}`;
  if (kind === 'osc99') return `${OSC}99;;${body}${OSC.slice(0, 1)}\\`;
  return `${OSC}9;${body.replace(/^\d+;/, '')}${ST}`; // OSC 9 followed by "<digit>;" would read as a ConEmu command
}

/** No control characters inside a sequence (they would end it, or be run). */
function clean(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 200);
}

/** The notification sequence a terminal takes, by `TERM_PROGRAM` / `TERM`: kitty its own, rxvt and foot 777, else 9. */
export function notifyFor(env: Readonly<Record<string, string | undefined>>): Notify {
  const term = `${env.TERM_PROGRAM ?? ''} ${env.TERM ?? ''}`.toLowerCase();
  if (term.includes('kitty')) return 'osc99';
  if (/rxvt|foot/.test(term)) return 'osc777';
  return 'osc9';
}
