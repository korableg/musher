/**
 * One process drives a run at a time: its lease in the run's row (`Store.claim`) — pid, host, a token of this drive
 * and a heartbeat (`seen`, every `HEARTBEAT_MS`). Another process takes a run over only when its owner is gone: on
 * this host its pid is dead; anywhere its heartbeat is older than `STALE_MS` (a crash on another host, a reused pid, a
 * process stopped for that long — it notices on waking up and stops).
 */

import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { processAlive } from '../core/process.ts';
import { FlowError } from './errors.ts';
import type { Owner, Store } from './store.ts';

export const HEARTBEAT_MS = 30_000;
const STALE_MS = 5 * 60_000;

/** This process, as a run's new owner. */
export function newOwner(now = new Date()): Owner {
  return { pid: process.pid, host: hostname(), token: randomUUID(), seen: now.toISOString() };
}

/** Whether the owner still drives its run. */
export function ownerAlive(owner: Owner, now = Date.now(), pidAlive: (pid: number) => boolean = processAlive): boolean {
  if (!(now - Date.parse(owner.seen) <= STALE_MS)) return false;
  return owner.host !== hostname() || pidAlive(owner.pid);
}

/** The run is driven by another live process. */
export class RunBusy extends FlowError {
  override name = 'RunBusy';

  constructor(
    readonly run: string,
    readonly owner: Owner,
  ) {
    super(`прогон ${run} уже выполняется (pid ${owner.pid}${owner.host === hostname() ? '' : ` на ${owner.host}`})`);
  }
}

/** The run was deleted or taken over while this process drove it: it stopped without writing anything more. */
export class RunLost extends FlowError {
  override name = 'RunLost';
}

/** A lease is a capability to write one run. A heartbeat alone cannot protect delayed completions. */
export class RunLease {
  private readonly lost = new AbortController();
  readonly signal = this.lost.signal;
  private readonly heartbeat: NodeJS.Timeout;

  private constructor(
    readonly store: Store,
    readonly id: string,
    private readonly token: string,
  ) {
    this.heartbeat = setInterval(() => {
      try {
        if (store.beat(id, token, new Date().toISOString())) return;
      } catch {
        // If the heartbeat cannot be written, stop this drive as well.
      }
      this.lost.abort(new RunLost(`прогон ${id} перехвачен или удалён`));
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  static acquire(store: Store, id: string, create?: () => void): RunLease {
    const owner = newOwner();
    const claim = () => {
      create?.();
      const busy = store.claim(id, owner, ownerAlive);
      if (busy) throw new RunBusy(id, busy);
    };
    if (create) store.transaction(claim);
    else claim();
    return new RunLease(store, id, owner.token);
  }

  /** Check eligibility under the same writer lock as the claim. Start the heartbeat only after commit. */
  static tryAcquire(store: Store, id: string, eligible: () => boolean): RunLease | undefined {
    const owner = newOwner();
    const claimed = store.transaction(() => eligible() && store.claim(id, owner, ownerAlive) === null);
    return claimed ? new RunLease(store, id, owner.token) : undefined;
  }

  readonly assertOwned = (): void => {
    this.signal.throwIfAborted();
    const owner = this.store.owner(this.id);
    if (owner?.token === this.token) return;
    if (!owner && !this.store.getRun(this.id))
      throw new RunLost(`прогон ${this.id} удалён, пока шёл (musher discard?) — остановлен`);
    throw new RunLost(
      `прогон ${this.id} перехвачен другим процессом${owner ? ` (pid ${owner.pid})` : ''} — этот остановлен`,
    );
  };

  write<T>(write: () => T): T {
    return this.store.transaction(() => {
      this.assertOwned();
      return write();
    });
  }

  release(): void {
    clearInterval(this.heartbeat);
    this.store.release(this.id, this.token);
  }
}
