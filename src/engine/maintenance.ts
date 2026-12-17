import { errorMessage } from '../core/errors.ts';
import type { Workspace } from '../flow/actions/git.ts';
import { RunWorkspace } from '../git/worktree.ts';
import type { Attachments } from './attachments.ts';
import { ownerAlive, RunLease } from './lease.ts';
import type { Runners } from './runners.ts';
import { runWorktrees } from './runs.ts';
import type { Pruned, Store } from './store.ts';

/** What `prune()` removed (or would): the runs, the checkpoints, and the store's bytes on disk around it. */
export interface PruneReport extends Pruned {
  before: number | null; // null: the store isn't on disk
  after: number | null;
  vacuum: string | null; // why the space wasn't given back (another process uses the file); null: it was, or a dry run
}

export class RunMaintenance {
  constructor(
    private readonly store: Store,
    private readonly runners: Pick<Runners, 'remove'>,
    private readonly shelf: Pick<Attachments, 'drop'>,
  ) {}

  async discard(id: string): Promise<Workspace[]> {
    const lease = RunLease.acquire(this.store, id);
    try {
      const worktrees = runWorktrees(this.store, id);
      await this.runners.remove(id, lease.assertOwned);
      for (const tree of worktrees) {
        lease.assertOwned();
        const shared = this.store
          .listRuns()
          .some((other) => other.id !== id && other.worktrees.some((w) => w.workdir === tree.workdir));
        if (!shared) await new RunWorkspace(tree.repo, tree.name, tree.branch).discard();
      }
      lease.write(() => this.store.deleteRun(id));
      this.shelf.drop(id);
      return worktrees;
    } finally {
      lease.release();
    }
  }

  async prune(olderThan: number, opts: { dryRun?: boolean; now?: Date }): Promise<PruneReport> {
    const cutoff = new Date((opts.now ?? new Date()).getTime() - olderThan).toISOString();
    const before = this.store.size();
    const planned = this.store.prune(cutoff, { dryRun: true, alive: ownerAlive });
    if (opts.dryRun) return { ...planned, before, after: before, vacuum: null };
    const leases: RunLease[] = [];
    const releaseErrors: unknown[] = [];
    let pruned: Pruned;
    try {
      for (const { id } of planned.runs) {
        const lease = RunLease.tryAcquire(this.store, id, () => {
          const run = this.store.getRun(id);
          return run?.status === 'done' && run.updated < cutoff;
        });
        if (lease) leases.push(lease);
      }
      for (const lease of leases) {
        lease.assertOwned();
        await this.runners.remove(lease.id, lease.assertOwned);
      }
      pruned = this.store.transaction(() => {
        for (const lease of leases) lease.assertOwned();
        // All and only these runs have been checked under the writer lock.
        return this.store.prune(cutoff, { dryRun: false, runs: leases.map((l) => l.id), alive: () => false });
      });
      for (const run of pruned.runs) this.shelf.drop(run.id);
    } finally {
      for (const lease of leases) {
        try {
          lease.release();
        } catch (error) {
          releaseErrors.push(error);
        }
      }
    }
    if (releaseErrors.length) throw releaseErrors[0];
    return { ...pruned, before, vacuum: this.compact(), after: this.store.size() };
  }

  private compact(): string | null {
    for (const { id } of this.store.listRuns()) {
      const owner = this.store.owner(id);
      if (owner && ownerAlive(owner)) return `прогон ${id} ведёт другой процесс (pid ${owner.pid})`;
    }
    try {
      this.store.vacuum();
      return null;
    } catch (error) {
      return errorMessage(error);
    }
  }
}
