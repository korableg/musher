import type { Attachment } from '../core/attachments.ts';
import { END } from '../core/events.ts';
import type { Workspace } from '../flow/actions/git.ts';
import type { Position, StoredView } from '../scenario/visit.ts';
import type {
  Checkpoint,
  EffectRecord,
  ErrorRun,
  JournalBody,
  JournalEntry,
  JournalInit,
  Owner,
  Pruned,
  RunPatch,
  RunRecord,
  Store,
} from './store.ts';

export class MemoryStore implements Store {
  private readonly runs = new Map<string, RunRecord>();
  private readonly checkpoints = new Map<string, Checkpoint[]>();
  private readonly progress = new Map<string, string>(); // run\0node\0key → JSON
  private readonly effects = new Map<string, string>(); // run\0key → JSON
  private readonly aliases: { key: string; run: string }[] = [];
  private readonly owners = new Map<string, Owner>();
  private readonly attachments = new Map<string, Attachment>();
  private readonly journals = new Map<string, JournalEntry[]>();
  private seq = 0; // the journal's, over every run

  constructor(private readonly now: () => string = () => new Date().toISOString()) {}

  private writing = false;

  transaction<T>(write: () => T): T {
    if (this.writing) return write();
    // Test store. Roll back the same records as SQLite, including a partially appended journal.
    const { runs, checkpoints, progress, effects, aliases, owners, attachments, journals, seq } = this;
    const before = structuredClone({
      runs,
      checkpoints,
      progress,
      effects,
      aliases,
      owners,
      attachments,
      journals,
      seq,
    });
    this.writing = true;
    try {
      return write();
    } catch (error) {
      Object.assign(this, before);
      throw error;
    } finally {
      this.writing = false;
    }
  }

  createRun(
    run: RunRecord,
    data: Uint8Array,
    position: Position,
    view: StoredView,
    journal: readonly JournalInit[] = [],
  ): void {
    if (this.runs.has(run.id)) throw new Error(`run ${run.id} exists`);
    this.transaction(() => {
      this.runs.set(run.id, json(run));
      this.checkpoints.set(run.id, [this.checkpoint(run.id, 0, data, position, view)]);
      this.appendJournal(run.id, journal);
      if (run.key && run.key !== run.id) this.addAlias(run.key, run.id);
    });
  }

  getRun(id: string): RunRecord | undefined {
    const run = this.runs.get(id);
    return run && json(run);
  }

  listRuns(): RunRecord[] {
    return [...this.runs.values()].map(json).sort((a, b) => a.created.localeCompare(b.created));
  }

  recentRuns(limit: number): ErrorRun[] {
    return this.listRuns()
      .reverse()
      .sort((a, b) => b.updated.localeCompare(a.updated))
      .slice(0, limit);
  }

  updateRun(id: string, patch: RunPatch, journal: readonly JournalInit[] = []): void {
    const run = this.runs.get(id);
    if (!run) throw new Error(`no run ${id}`);
    const updated = json({ ...run, ...patch, updated: this.now() });
    if (journal.length) this.appendJournal(id, journal);
    this.runs.set(id, updated);
  }

  lastCheckpoint(run: string): Checkpoint | undefined {
    const last = this.checkpoints.get(run)?.at(-1);
    return last && copied(last);
  }

  commit(
    run: string,
    node: string,
    data: Uint8Array,
    position: Position | null,
    view: StoredView,
    patch: RunPatch,
    journal: readonly JournalInit[] = [],
  ): Checkpoint {
    return this.transaction(() => {
      const list = this.checkpoints.get(run);
      if (!list) throw new Error(`no run ${run}`);
      const checkpoint = this.checkpoint(run, (list.at(-1)?.seq ?? -1) + 1, data, position, view); // pruned: not the length
      list.push(checkpoint);
      this.clearProgress(run, node);
      this.updateRun(run, patch);
      this.appendJournal(run, journal);
      if (patch.key && patch.key !== run) this.addAlias(patch.key, run);
      return copied(checkpoint);
    });
  }

  addWorktree(run: string, worktree: Workspace): void {
    const record = this.runs.get(run);
    if (!record) throw new Error(`no run ${run}`);
    if (record.worktrees.some((w) => w.repo === worktree.repo && w.branch === worktree.branch)) return;
    this.runs.set(run, json({ ...record, worktrees: [...record.worktrees, worktree], updated: this.now() }));
  }

  getProgress(run: string, node: string, key: string): unknown {
    const value = this.progress.get(`${run}\0${node}\0${key}`);
    return value === undefined ? undefined : JSON.parse(value);
  }

  setProgress(run: string, node: string, key: string, value: unknown): void {
    this.progress.set(`${run}\0${node}\0${key}`, JSON.stringify(value));
  }

  clearProgress(run: string, node: string): void {
    for (const key of this.progress.keys()) if (key.startsWith(`${run}\0${node}\0`)) this.progress.delete(key);
  }

  getEffect(run: string, key: string): EffectRecord | undefined {
    const value = this.effects.get(`${run}\0${key}`);
    return value === undefined ? undefined : (JSON.parse(value) as EffectRecord);
  }

  setEffect(run: string, key: string, effect: EffectRecord): void {
    this.effects.set(`${run}\0${key}`, JSON.stringify(effect));
  }

  appendJournal(run: string, entries: readonly JournalInit[]): void {
    if (!this.runs.has(run)) throw new Error(`no run ${run}`);
    const list = this.journals.get(run) ?? [];
    const batch = entries.map((entry) => json({ ...entry, seq: ++this.seq, ts: this.now() }));
    for (const entry of batch) list.push(entry);
    this.journals.set(run, list);
  }

  journal(run: string, kinds?: readonly JournalBody['kind'][]): JournalEntry[] {
    const entries = this.journals.get(run) ?? [];
    return (kinds ? entries.filter((entry) => kinds.includes(entry.body.kind)) : entries).map(json);
  }

  claim(id: string, owner: Owner, alive: (current: Owner) => boolean): Owner | null {
    if (!this.runs.has(id)) throw new Error(`no run ${id}`);
    const current = this.owners.get(id);
    if (current !== undefined && current.token !== owner.token && alive(current)) return json(current);
    this.owners.set(id, json(owner));
    return null;
  }

  beat(id: string, token: string, seen: string): boolean {
    const current = this.owners.get(id);
    if (current?.token !== token) return false;
    current.seen = seen;
    return true;
  }

  release(id: string, token: string): void {
    if (this.owners.get(id)?.token === token) this.owners.delete(id);
  }

  owner(id: string): Owner | null {
    const current = this.owners.get(id);
    return current === undefined ? null : json(current);
  }

  addAlias(key: string, run: string): void {
    if (!this.aliases.some((a) => a.key === key && a.run === run)) this.aliases.push({ key, run });
  }

  aliasRuns(key: string): string[] {
    return this.aliases.filter((a) => a.key === key).map((a) => a.run);
  }

  addAttachment(attachment: Attachment): void {
    if (this.attachments.has(attachment.id)) throw new Error(`attachment ${attachment.id} exists`);
    this.attachments.set(attachment.id, json(attachment));
  }

  getAttachment(id: string): Attachment | undefined {
    const attachment = this.attachments.get(id);
    return attachment && json(attachment);
  }

  listAttachments(run: string | null): Attachment[] {
    return [...this.attachments.values()].filter((a) => a.run === run).map(json);
  }

  moveAttachment(id: string, run: string, path: string): void {
    const attachment = this.attachments.get(id);
    if (attachment === undefined) throw new Error(`no attachment ${id}`);
    if (!this.runs.has(run)) throw new Error(`no run ${run}`); // as SQLite's foreign key
    this.attachments.set(id, { ...attachment, run, path });
  }

  deleteAttachment(id: string): void {
    this.attachments.delete(id);
  }

  prune(cutoff: string, opts: { dryRun: boolean; alive: (owner: Owner) => boolean; runs?: readonly string[] }): Pruned {
    const runs = this.listRuns()
      .filter(
        (run) =>
          run.status === 'done' && run.updated < cutoff && (opts.runs === undefined || opts.runs.includes(run.id)),
      )
      .filter((run) => {
        const owner = this.owners.get(run.id);
        return owner === undefined || !opts.alive(json(owner));
      })
      .map(({ id, key, ending, updated }) => ({ id, key, ending, updated }));
    const gone = new Set(runs.map((run) => run.id));
    let checkpoints = 0;
    for (const [run, list] of this.checkpoints) if (!gone.has(run)) checkpoints += Math.max(0, list.length - 1);
    if (opts.dryRun) return { runs, checkpoints };
    for (const run of gone) this.deleteRun(run);
    for (const list of this.checkpoints.values()) list.splice(0, list.length - 1);
    return { runs, checkpoints };
  }

  vacuum(): void {}

  size(): number | null {
    return null;
  }

  close(): void {}

  private checkpoint(
    run: string,
    seq: number,
    data: Uint8Array,
    position: Position | null,
    view: StoredView,
  ): Checkpoint {
    const node = position?.node ?? END;
    return { run, seq, node, data: data.slice(), position: json(position), view: json(view), ts: this.now() };
  }

  deleteRun(id: string): void {
    this.aliases.splice(0, this.aliases.length, ...this.aliases.filter((a) => a.run !== id));
    for (const attachment of this.attachments.values())
      if (attachment.run === id) this.attachments.delete(attachment.id);
    this.runs.delete(id);
    this.owners.delete(id);
    this.checkpoints.delete(id);
    this.journals.delete(id);
    for (const map of [this.progress, this.effects])
      for (const key of map.keys()) if (key.startsWith(`${id}\0`)) map.delete(key);
  }
}

function json<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** A checkpoint as a reader gets it: its JSON round-tripped, its data's bytes copied. */
function copied(checkpoint: Checkpoint): Checkpoint {
  const { data, ...rest } = checkpoint;
  return { ...json(rest), data: data === null ? null : data.slice() };
}
