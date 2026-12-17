/**
 * The runs on disk: `<stateDir>/runs.sqlite` (`bun:sqlite`, WAL — `status` in one terminal while a run writes in
 * another). The tables are those of `Store`; `commit` is one transaction, so a crash leaves either the node done
 * (its checkpoint, its progress dropped) or not done at all (its progress kept for the re-run).
 *
 * Migrations run on open in one transaction. `schema_version` mirrors the library's filename history
 * for earlier musher versions. A file written by a newer musher is refused.
 *
 * Transactions that read before they write are `immediate` (the write lock taken up front): a deferred one that has
 * to upgrade its lock fails at once with SQLITE_BUSY in WAL, `busy_timeout` notwithstanding.
 */

import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import type { Attachment, AttachmentKind } from '../core/attachments.ts';
import { END, type RunEnding } from '../core/events.ts';
import type { Workspace } from '../flow/actions/git.ts';
import type { Position, StoredView } from '../scenario/visit.ts';
import { upgrade } from './migrations/index.ts';
import {
  PATCH_FIELDS,
  type Checkpoint,
  type EffectRecord,
  type ErrorRun,
  type JournalBody,
  type JournalEntry,
  type JournalInit,
  type Owner,
  type Pending,
  type Pruned,
  type RunPatch,
  type RunRecord,
  type RunStatus,
  type Store,
} from './store.ts';

export const RUNS_FILE = 'runs.sqlite';

export { MIGRATIONS, SCHEMA_VERSION } from './migrations/index.ts';

interface RunRow {
  id: string;
  key: string | null;
  flow: string;
  scenario: string | null;
  status: string;
  ending: string | null;
  error: string | null;
  waiting: string | null;
  skip: string;
  routes: string;
  dry_run: number | null;
  request: string;
  repo: string;
  worktrees: string;
  remarks: string;
  created: string;
  updated: string;
}

interface OwnerRow {
  owner_pid: number | null;
  owner_host: string | null;
  owner_token: string | null;
  owner_seen: string | null;
}

interface AttachmentRow {
  id: string;
  run: string | null;
  kind: string;
  name: string;
  mime: string;
  path: string;
  size: number;
  width: number | null;
  height: number | null;
  created: string;
}

interface JournalRow {
  seq: number;
  run: string;
  node: string | null;
  kind: string;
  body: string;
  ts: string;
}

interface CheckpointRow {
  run: string;
  seq: number;
  node: string;
  data: Uint8Array | null;
  position: string;
  view: string | null;
  ts: string;
}

export class SqliteStore implements Store {
  private readonly db: Database;
  private closed = false;

  constructor(
    readonly path: string,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { strict: true }); // strict: `@id` binds the key `id`
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 5000');
    try {
      upgrade(this.db, path);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** `<stateDir>/runs.sqlite`. */
  static open(stateDir: string): SqliteStore {
    return new SqliteStore(join(stateDir, RUNS_FILE));
  }

  get version(): number {
    const row = this.one<{ version: number }>('SELECT version FROM schema_version');
    return row?.version ?? 0;
  }

  transaction<T>(write: () => T): T {
    return this.db.transaction(write).immediate();
  }

  createRun(
    run: RunRecord,
    data: Uint8Array,
    position: Position,
    view: StoredView,
    journal: readonly JournalInit[] = [],
  ): void {
    this.db
      .transaction(() => {
        this.db
          .query(
            `INSERT INTO runs (id, key, flow, scenario, status, ending, error, waiting, skip, routes, dry_run,
                               request, repo, worktrees, remarks, created, updated)
             VALUES (@id, @key, @flow, @scenario, @status, @ending, @error, @waiting, @skip, @routes, @dry_run,
                     @request, @repo, @worktrees, @remarks, @created, @updated)`,
          )
          .run({
            ...run,
            ending: run.ending === null ? null : JSON.stringify(run.ending),
            waiting: run.waiting === null ? null : JSON.stringify(run.waiting),
            skip: JSON.stringify(run.skip),
            routes: JSON.stringify(run.routes),
            dry_run: run.dry_run === null ? null : run.dry_run ? 1 : 0,
            worktrees: JSON.stringify(run.worktrees),
            remarks: JSON.stringify(run.remarks),
          });
        this.insertCheckpoint(run.id, 0, data, position, view);
        this.insertJournal(run.id, journal);
        if (run.key && run.key !== run.id) this.addAlias(run.key, run.id);
      })
      .immediate();
  }

  getRun(id: string): RunRecord | undefined {
    const row = this.one<RunRow>('SELECT * FROM runs WHERE id = ?', id);
    return row && runOf(row);
  }

  listRuns(): RunRecord[] {
    return (this.db.query('SELECT * FROM runs ORDER BY created, rowid').all() as RunRow[]).map(runOf);
  }

  recentRuns(limit: number): ErrorRun[] {
    return this.db
      .query('SELECT id, key, status, error, updated FROM runs ORDER BY updated DESC, created DESC, rowid DESC LIMIT ?')
      .all(limit) as ErrorRun[];
  }

  updateRun(id: string, patch: RunPatch, journal: readonly JournalInit[] = []): void {
    if (!journal.length) return this.patchRun(id, patch);
    this.db
      .transaction(() => {
        this.patchRun(id, patch);
        this.insertJournal(id, journal);
      })
      .immediate();
  }

  private patchRun(id: string, patch: RunPatch): void {
    const sets: string[] = ['updated = @updated'];
    const values: Record<string, string | number | null> = { id, updated: this.now() };
    for (const field of PATCH_FIELDS) {
      const value = patch[field];
      if (value === undefined) continue;
      sets.push(`${field} = @${field}`);
      values[field] = typeof value === 'object' && value !== null ? JSON.stringify(value) : value;
    }
    const changed = this.db.query(`UPDATE runs SET ${sets.join(', ')} WHERE id = @id`).run(values).changes;
    if (!changed) throw new Error(`no run ${id}`);
  }

  lastCheckpoint(run: string): Checkpoint | undefined {
    const row = this.one<CheckpointRow>('SELECT * FROM checkpoints WHERE run = ? ORDER BY seq DESC LIMIT 1', run);
    return row && checkpointOf(row);
  }

  /** Every checkpoint of the run, oldest first: the run's history. */
  checkpoints(run: string): Checkpoint[] {
    return (this.db.query('SELECT * FROM checkpoints WHERE run = ? ORDER BY seq').all(run) as CheckpointRow[]).map(
      checkpointOf,
    );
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
    return this.db
      .transaction(() => {
        const last = this.one<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM checkpoints WHERE run = ?', run);
        const seq = last?.seq ?? null;
        if (seq === null) throw new Error(`no run ${run}`);
        const checkpoint = this.insertCheckpoint(run, seq + 1, data, position, view);
        this.clearProgress(run, node);
        this.updateRun(run, patch);
        this.insertJournal(run, journal);
        if (patch.key && patch.key !== run) this.addAlias(patch.key, run);
        return checkpoint;
      })
      .immediate();
  }

  addWorktree(run: string, worktree: Workspace): void {
    this.db
      .transaction(() => {
        const row = this.one<{ worktrees: string }>('SELECT worktrees FROM runs WHERE id = ?', run);
        if (row === undefined) throw new Error(`no run ${run}`);
        const worktrees = JSON.parse(row.worktrees) as Workspace[];
        if (worktrees.some((w) => w.repo === worktree.repo && w.branch === worktree.branch)) return;
        this.db
          .query('UPDATE runs SET worktrees = ?, updated = ? WHERE id = ?')
          .run(JSON.stringify([...worktrees, worktree]), this.now(), run);
      })
      .immediate();
  }

  getProgress(run: string, node: string, key: string): unknown {
    const row = this.one<{ value: string }>(
      'SELECT value FROM progress WHERE run = ? AND node = ? AND key = ?',
      run,
      node,
      key,
    );
    return row === undefined ? undefined : JSON.parse(row.value);
  }

  setProgress(run: string, node: string, key: string, value: unknown): void {
    this.db
      .query(
        `INSERT INTO progress (run, node, key, value) VALUES (?, ?, ?, ?)
         ON CONFLICT (run, node, key) DO UPDATE SET value = excluded.value`,
      )
      .run(run, node, key, JSON.stringify(value) ?? 'null');
  }

  clearProgress(run: string, node: string): void {
    this.db.query('DELETE FROM progress WHERE run = ? AND node = ?').run(run, node);
  }

  getEffect(run: string, key: string): EffectRecord | undefined {
    const row = this.one<{ status: 'intent' | 'done'; result: string }>(
      'SELECT status, result FROM effects WHERE run = ? AND key = ?',
      run,
      key,
    );
    return row && { status: row.status, result: JSON.parse(row.result) };
  }

  setEffect(run: string, key: string, effect: EffectRecord): void {
    this.db
      .query(
        `INSERT INTO effects (run, key, status, result) VALUES (?, ?, ?, ?)
         ON CONFLICT (run, key) DO UPDATE SET status = excluded.status, result = excluded.result`,
      )
      .run(run, key, effect.status, JSON.stringify(effect.result) ?? 'null');
  }

  appendJournal(run: string, entries: readonly JournalInit[]): void {
    this.db
      .transaction(() => {
        if (this.one<{ id: string }>('SELECT id FROM runs WHERE id = ?', run) === undefined)
          throw new Error(`no run ${run}`);
        this.insertJournal(run, entries);
      })
      .immediate();
  }

  journal(run: string, kinds?: readonly JournalBody['kind'][]): JournalEntry[] {
    if (kinds?.length === 0) return [];
    const filter = kinds ? ` AND kind IN (${kinds.map(() => '?').join(', ')})` : '';
    const query = this.db.query(`SELECT * FROM journal WHERE run = ?${filter} ORDER BY seq`);
    return (query.all(run, ...(kinds ?? [])) as JournalRow[]).map(journalOf);
  }

  claim(id: string, owner: Owner, alive: (current: Owner) => boolean): Owner | null {
    return this.db
      .transaction(() => {
        const row = this.one<OwnerRow>(
          'SELECT owner_pid, owner_host, owner_token, owner_seen FROM runs WHERE id = ?',
          id,
        );
        if (row === undefined) throw new Error(`no run ${id}`);
        const current = ownerOf(row);
        if (current !== null && current.token !== owner.token && alive(current)) return current;
        this.db
          .query('UPDATE runs SET owner_pid = ?, owner_host = ?, owner_token = ?, owner_seen = ? WHERE id = ?')
          .run(owner.pid, owner.host, owner.token, owner.seen, id);
        return null;
      })
      .immediate();
  }

  beat(id: string, token: string, seen: string): boolean {
    return (
      this.db.query('UPDATE runs SET owner_seen = ? WHERE id = ? AND owner_token = ?').run(seen, id, token).changes > 0
    );
  }

  release(id: string, token: string): void {
    this.db
      .query(
        `UPDATE runs SET owner_pid = NULL, owner_host = NULL, owner_token = NULL, owner_seen = NULL
         WHERE id = ? AND owner_token = ?`,
      )
      .run(id, token);
  }

  owner(id: string): Owner | null {
    const row = this.one<OwnerRow>('SELECT owner_pid, owner_host, owner_token, owner_seen FROM runs WHERE id = ?', id);
    return row === undefined ? null : ownerOf(row);
  }

  addAlias(key: string, run: string): void {
    this.db
      .query(
        'INSERT OR IGNORE INTO aliases (key, run, seq) VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM aliases))',
      )
      .run(key, run);
  }

  aliasRuns(key: string): string[] {
    return (this.db.query('SELECT run FROM aliases WHERE key = ? ORDER BY seq').all(key) as { run: string }[]).map(
      (r) => r.run,
    );
  }

  addAttachment(attachment: Attachment): void {
    this.db
      .query(
        `INSERT INTO attachments (id, run, kind, name, mime, path, size, width, height, created)
         VALUES (@id, @run, @kind, @name, @mime, @path, @size, @width, @height, @created)`,
      )
      .run({ ...attachment });
  }

  getAttachment(id: string): Attachment | undefined {
    const row = this.one<AttachmentRow>('SELECT * FROM attachments WHERE id = ?', id);
    return row && attachmentOf(row);
  }

  listAttachments(run: string | null): Attachment[] {
    return (this.db.query('SELECT * FROM attachments WHERE run IS ? ORDER BY rowid').all(run) as AttachmentRow[]).map(
      attachmentOf,
    );
  }

  moveAttachment(id: string, run: string, path: string): void {
    const changed = this.db.query('UPDATE attachments SET run = ?, path = ? WHERE id = ?').run(run, path, id).changes;
    if (!changed) throw new Error(`no attachment ${id}`);
  }

  deleteAttachment(id: string): void {
    this.db.query('DELETE FROM attachments WHERE id = ?').run(id);
  }

  deleteRun(id: string): void {
    this.db.query('DELETE FROM runs WHERE id = ?').run(id); // the rest cascades
  }

  prune(cutoff: string, opts: { dryRun: boolean; alive: (owner: Owner) => boolean; runs?: readonly string[] }): Pruned {
    const work = this.db.transaction((): Pruned => {
      const rows = this.db
        .query("SELECT * FROM runs WHERE status = 'done' AND updated < ? ORDER BY updated, rowid")
        .all(cutoff) as (RunRow & OwnerRow)[];
      const runs = rows
        .filter((row) => opts.runs === undefined || opts.runs.includes(row.id))
        .filter((row) => {
          const owner = ownerOf(row);
          return owner === null || !opts.alive(owner);
        })
        .map(runOf)
        .map(({ id, key, ending, updated }) => ({ id, key, ending, updated }));
      const gone = JSON.stringify(runs.map((run) => run.id));
      const older = `FROM checkpoints WHERE run NOT IN (SELECT value FROM json_each(?))
                     AND seq < (SELECT MAX(c.seq) FROM checkpoints c WHERE c.run = checkpoints.run)`;
      if (opts.dryRun)
        return { runs, checkpoints: this.one<{ n: number }>(`SELECT COUNT(*) AS n ${older}`, gone)?.n ?? 0 };
      const remove = this.db.query('DELETE FROM runs WHERE id = ?');
      for (const run of runs) remove.run(run.id); // the rest cascades
      return { runs, checkpoints: this.db.query(`DELETE ${older}`).run(gone).changes };
    });
    return opts.dryRun ? work.deferred() : work.immediate();
  }

  vacuum(): void {
    this.db.exec('VACUUM');
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); // the WAL the VACUUM wrote, folded back and emptied
  }

  size(): number | null {
    const bytes = (path: string) => (existsSync(path) ? statSync(path).size : 0);
    return bytes(this.path) + bytes(`${this.path}-wal`);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** One row, or undefined (`bun:sqlite` gives null). */
  private one<T>(sql: string, ...params: SQLQueryBindings[]): T | undefined {
    return (this.db.query(sql).get(...params) as T | null) ?? undefined;
  }

  private insertCheckpoint(
    run: string,
    seq: number,
    data: Uint8Array,
    position: Position | null,
    view: StoredView,
  ): Checkpoint {
    const node = position?.node ?? END;
    const ts = this.now();
    this.db
      .query('INSERT INTO checkpoints (run, seq, node, data, position, view, ts) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(run, seq, node, data, JSON.stringify(position), JSON.stringify(view), ts);
    const kept = JSON.parse(JSON.stringify({ position, view })) as Pick<Checkpoint, 'position' | 'view'>;
    return { run, seq, node, data: data.slice(), ...kept, ts };
  }

  private insertJournal(run: string, entries: readonly JournalInit[]): void {
    const insert = this.db.query('INSERT INTO journal (run, node, kind, body, ts) VALUES (?, ?, ?, ?, ?)');
    for (const entry of entries) insert.run(run, entry.node, entry.body.kind, JSON.stringify(entry.body), this.now());
  }
}

function runOf(row: RunRow): RunRecord {
  return {
    id: row.id,
    key: row.key,
    flow: row.flow,
    scenario: row.scenario,
    status: row.status as RunStatus,
    ending: row.ending === null ? null : (JSON.parse(row.ending) as RunEnding),
    error: row.error,
    waiting: row.waiting === null ? null : (JSON.parse(row.waiting) as Pending),
    skip: JSON.parse(row.skip) as string[],
    routes: JSON.parse(row.routes) as string[],
    dry_run: row.dry_run === null ? null : row.dry_run !== 0, // NULL: a row before v8
    request: row.request,
    repo: row.repo,
    worktrees: JSON.parse(row.worktrees) as Workspace[],
    remarks: JSON.parse(row.remarks) as string[],
    created: row.created,
    updated: row.updated,
  };
}

function ownerOf(row: OwnerRow): Owner | null {
  const { owner_pid: pid, owner_host: host, owner_token: token, owner_seen: seen } = row;
  return pid === null || host === null || token === null || seen === null ? null : { pid, host, token, seen };
}

function attachmentOf(row: AttachmentRow): Attachment {
  return { ...row, kind: row.kind as AttachmentKind };
}

function journalOf(row: JournalRow): JournalEntry {
  return { seq: row.seq, node: row.node, body: JSON.parse(row.body) as JournalEntry['body'], ts: row.ts };
}

function checkpointOf(row: CheckpointRow): Checkpoint {
  return {
    run: row.run,
    seq: row.seq,
    node: row.node,
    data: row.data === null ? null : new Uint8Array(row.data), // NULL: a row before v5
    position: JSON.parse(row.position) as Position | null, // a row before v4: the old cursor, `Position` refuses it
    view: row.view === null ? null : (JSON.parse(row.view) as StoredView),
    ts: row.ts,
  };
}
