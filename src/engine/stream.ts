/**
 * The way out for the events of one start/resume. Each event is redacted, stamped with the run and its number (from
 * 1), applied to the run's status, noted for the supervisor and given to every subscriber and — until the end — to
 * the iterator of `start`/`resume`. The end (`waiting`, `done`, `failed`, `interrupted`) is held back until
 * `release()`, so the iterator's last event is it; what comes after (a late answer of the supervisor) reaches the
 * subscribers only.
 */

import { stamp, type FlowEvent, type RunEvent } from '../core/events.ts';
import type { StatusTracker } from '../status/index.ts';

/** The ends of a start/resume: the last event of its iterator. */
const ENDS: ReadonlySet<string> = new Set(['waiting', 'done', 'failed', 'interrupted']);

interface OutletDeps {
  redact(event: FlowEvent): FlowEvent;
  /** The run's status, kept up with every event. */
  status: StatusTracker;
  /** What the supervisor reads of the run. */
  note(event: RunEvent): void;
  listeners: Iterable<(event: RunEvent) => void>;
  /** The iterator's queue. */
  push(event: RunEvent): void;
}

export class Outlet {
  private seq = 0;
  private end: FlowEvent | null = null;
  private released = false;
  private readonly pending: [FlowEvent, boolean][] = [];
  private giving = false;

  constructor(
    private readonly run: string,
    private readonly deps: OutletDeps,
  ) {}

  emit(event: FlowEvent): void {
    const clean = this.deps.redact(event);
    if (this.released) this.give(clean, false);
    else if (ENDS.has(clean.kind)) this.end = clean;
    else this.give(clean, true);
  }

  /** The end given on; from now on events reach the subscribers only. */
  release(): void {
    if (this.released) return;
    this.released = true;
    if (this.end !== null) this.give(this.end, true);
  }

  /** The end was emitted: nothing more is asked of the start/resume. */
  get ended(): boolean {
    return this.end !== null || this.released;
  }

  /**
   * In order of arrival: a subscriber may ask something of the engine that emits (`pause()`), and its events go after
   * the one it was given.
   */
  private give(event: FlowEvent, iterator: boolean): void {
    this.pending.push([event, iterator]);
    if (this.giving) return;
    this.giving = true;
    try {
      for (let next = this.pending.shift(); next !== undefined; next = this.pending.shift()) this.deliver(...next);
    } finally {
      this.giving = false;
    }
  }

  private deliver(event: FlowEvent, iterator: boolean): void {
    const stamped = stamp(event, this.run, ++this.seq);
    this.deps.status.apply(stamped);
    this.deps.note(stamped);
    for (const listener of this.deps.listeners) {
      try {
        listener(stamped);
      } catch {
        // a client never stops the run
      }
    }
    if (iterator) this.deps.push(stamped);
  }
}
