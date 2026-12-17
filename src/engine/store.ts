/**
 * Where runs live. Synchronous on purpose (`bun:sqlite` is), and shaped like its tables:
 *
 * - `runs` (id, key, flow, scenario, status, ending, error, waiting, skip, routes, dry_run, request, repo, worktrees,
 *   remarks, created, updated, and the lease: the process driving the run) — `ending` how a done run is over (done or
 *   stopped, at which step), `dry_run` whether it started with `--dry-run` (a resume must match), `worktrees` the ones
 *   the run's steps made (`discard` removes them), `remarks` the developer's that no committed checkpoint took yet;
 * - `checkpoints` (run, seq, node, data, position, view, ts) — one at the start and one after every step, as the
 *   scenario gave them (`scenario/visit.ts`): `data` its opaque bytes, given back only on a resume; `commit` writes it
 *   together with the run's record and alias, dropping the step's progress in the same transaction;
 * - `progress` (run, node, key, value) — what a node keeps while it runs (agent sessions and answers, the form shown
 *   and its answer); dropped when the node is committed, so (run, node) is the node's current visit;
 * - `effects` (run, key, status `intent|done`, result) — what musher itself does once per run (a `git` commit);
 * - `aliases` (key, run, seq) — every key a run got on the way. An exact id takes priority over a key's latest run.
 * - `attachments` (id, run, kind, name, mime, path, size, width, height, created) — the files the developer gave
 *   (`engine/attachments.ts`); `run` is null until a run's agent gets one;
 * - `journal` (seq, run, node, kind, body, ts) — what passed through musher in the run, for its supervisor
 *   (`run_journal.ts`): the request, the actions and their results, the forms' decisions, the remarks, the checkpoints,
 *   a failure. Kept across checkpoints and resumes, written as it happens (a checkpoint's in `commit`'s transaction);
 *   `seq` grows over every run, so a run's entries in order are its by `seq`.
 *
 * Values are JSON (a checkpoint's data are bytes): the memory store round-trips them through JSON so it behaves like
 * SQLite.
 */

import type { Attachment } from '../core/attachments.ts';
import type { RunEnding } from '../core/events.ts';
import type { Workspace } from '../flow/actions/git.ts';
import type { FormRequest } from '../flow/form.ts';
import type { ProviderFailureInfo } from '../provider/failure.ts';
import type { Position, StoredView } from '../scenario/visit.ts';

export type FailureCategory = 'runtime' | 'provider' | 'git' | 'storage' | 'scenario' | 'unknown';

export type RunStatus = 'running' | 'waiting' | 'done' | 'failed' | 'interrupted';

/** The form a waiting run shows: the node, the progress key its answer goes to. */
export interface Pending {
  node: string;
  key: string;
  form: FormRequest;
}

export interface RunRecord {
  id: string;
  key: string | null; // the scenario's `Checkpoint.key`: `resume <key>` finds the run
  flow: string;
  scenario: string | null; // the real musher.yaml the run started with; null: a run older than that
  status: RunStatus;
  ending: RunEnding | null; // how a done run is over: its work finished or stopped by the developer, and at which step
  error: string | null; // why a failed run stopped
  waiting: Pending | null;
  skip: string[]; // --skip given at start
  routes: string[]; // --route given at start, as typed: the scenario's to read
  dry_run: boolean | null; // --dry-run given at start: a resume must match; null — a run of an older musher, unknown
  request: string; // what the run started with (`RunInput.request`)
  repo: string; // the repo it started in (`RunInput.repo`): every action's default cwd
  worktrees: Workspace[]; // what its steps made: `discard` removes them
  remarks: string[]; // the developer's remarks no committed checkpoint took yet: sent again in the next session
  created: string;
  updated: string;
}

/** The fields of a run record that change as it is driven. */
export const PATCH_FIELDS = ['key', 'status', 'ending', 'error', 'waiting', 'remarks'] as const;
export type RunPatch = Partial<Pick<RunRecord, (typeof PATCH_FIELDS)[number]>>;

export interface Checkpoint {
  run: string;
  seq: number;
  node: string; // the position's node: what runs next (`END` when the run is over)
  data: Uint8Array | null; // the scenario's, opaque; null: a row of an older musher (the run can't go on)
  /** The step at hand (null: the run is over) — as written; a row of an older musher holds something else: parse it. */
  position: Position | null;
  view: StoredView | null; // null: a row of an older musher
  ts: string;
}

/** The process driving a run (its lease): pid on host, a token of this drive, its last heartbeat. */
export interface Owner {
  pid: number;
  host: string;
  token: string;
  seen: string;
}

export interface EffectRecord {
  status: 'intent' | 'done';
  result: unknown;
}

/** A finished run `prune` removes (or would): what it says of it. */
export interface PrunedRun {
  id: string;
  key: string | null;
  ending: RunEnding | null;
  updated: string;
}

/** What `prune` removed (or would): the runs, and the older checkpoints of the runs that stay. */
export interface Pruned {
  runs: PrunedRun[];
  checkpoints: number;
}

/** What one journal entry says, by its kind; texts clipped as written (`run_journal.ts`). */
export type JournalBody =
  | { kind: 'start'; request: string; repo: string; flow: string; key: string | null }
  | {
      kind: 'agent';
      label: string;
      agent: string;
      prompt: string;
      resume_prompt: string | null; // sent instead of the prompt when the call continued a session
      answer: unknown;
    }
  | {
      kind: 'command';
      command: string;
      exit_code: number;
      output: string;
      canned: boolean; // the dry run's
    }
  | {
      kind: 'form';
      title: string;
      choice: string | null;
      comment: string | null;
      answers: string[]; // an option's text, or the developer's own
      values: Record<string, string | boolean>;
    }
  | { kind: 'remark'; text: string }
  | { kind: 'say'; text: string; level: 'info' | 'warning' | 'danger'; markdown?: boolean }
  | {
      kind: 'checkpoint';
      outcome: string;
      skipped: boolean;
      status: 'next' | 'done' | 'stopped';
      next: string | null;
      key: string | null; // only when this checkpoint changed it
    }
  | { kind: 'failed'; error: string; category?: FailureCategory; details?: ProviderFailureInfo }
  | { kind: 'resumed'; from: RunStatus }
  | { kind: 'retry'; details: ProviderFailureInfo };

/** A journal entry as it is written: the step it is of (null: the run's own) and what it says. */
export interface JournalInit {
  node: string | null;
  body: JournalBody;
}

/** A journal entry as it is read: its number (growing over every run) and when it was written. */
export interface JournalEntry extends JournalInit {
  seq: number;
  ts: string;
}

export type ErrorRun = Pick<RunRecord, 'id' | 'key' | 'status' | 'error' | 'updated'>;

export interface Store {
  /** Synchronous, nested write transaction. Reads (notably the owner token) hold the writer lock. */
  transaction<T>(write: () => T): T;
  /**
   * A new run with its first checkpoint (the scenario's data, the position of the first step, the view) and the first
   * entries of its journal.
   */
  createRun(
    run: RunRecord,
    data: Uint8Array,
    position: Position,
    view: StoredView,
    journal?: readonly JournalInit[],
  ): void;
  getRun(id: string): RunRecord | undefined;
  listRuns(): RunRecord[];
  recentRuns(limit: number): ErrorRun[];
  updateRun(id: string, patch: RunPatch, journal?: readonly JournalInit[]): void;
  lastCheckpoint(run: string): Checkpoint | undefined;
  /**
   * After a step (`node`): the next checkpoint (`position` null: the run is over), the step's progress dropped, the
   * run's record updated, the journal's entries added — atomically.
   */
  commit(
    run: string,
    node: string,
    data: Uint8Array,
    position: Position | null,
    view: StoredView,
    patch: RunPatch,
    journal?: readonly JournalInit[],
  ): Checkpoint;
  /** A worktree a step made, among the run's (the same repo and branch again: nothing changes). */
  addWorktree(run: string, worktree: Workspace): void;
  getProgress(run: string, node: string, key: string): unknown;
  setProgress(run: string, node: string, key: string, value: unknown): void;
  clearProgress(run: string, node: string): void;
  getEffect(run: string, key: string): EffectRecord | undefined;
  setEffect(run: string, key: string, effect: EffectRecord): void;
  /** Entries added to the run's journal, in order; an unknown run throws. */
  appendJournal(run: string, entries: readonly JournalInit[]): void;
  /** The run's journal, oldest first. */
  journal(run: string, kinds?: readonly JournalBody['kind'][]): JournalEntry[];
  /**
   * The run's lease taken for `owner`, unless its current owner is another one `alive` says still drives it: then
   * that owner is returned and nothing changes (one write transaction: two processes can't both win).
   */
  claim(id: string, owner: Owner, alive: (current: Owner) => boolean): Owner | null;
  /** The lease's heartbeat; false when the lease isn't `token`'s any more (taken over, the run gone). */
  beat(id: string, token: string, seen: string): boolean;
  /** The lease dropped, if it is still `token`'s. */
  release(id: string, token: string): void;
  owner(id: string): Owner | null;
  /** A key the run got (kept after the key changes again); adding it twice is a no-op. */
  addAlias(key: string, run: string): void;
  /** The runs that got the key, oldest first. */
  aliasRuns(key: string): string[];
  addAttachment(attachment: Attachment): void;
  getAttachment(id: string): Attachment | undefined;
  /** The run's attachments, oldest first; null — the ones given to no run yet. */
  listAttachments(run: string | null): Attachment[];
  /** The attachment given to a run: the run it is now, where its file is now. */
  moveAttachment(id: string, run: string, path: string): void;
  deleteAttachment(id: string): void;
  /** The run and everything of it, its aliases and attachments too. */
  deleteRun(id: string): void;
  /**
   * The state cleaned by hand (`musher prune`): every done run (finished or stopped) last updated before `cutoff`
   * (ISO) removed with everything of it — unless `alive` says its lease's owner still drives it —, and every other
   * run's checkpoints but the last (a resume needs only that one). `dryRun`: what it would remove, nothing changed.
   * One transaction.
   */
  prune(cutoff: string, opts: { dryRun: boolean; alive: (owner: Owner) => boolean; runs?: readonly string[] }): Pruned;
  /** The space of what was deleted given back to the file system (SQLite's VACUUM); throws when the file is busy. */
  vacuum(): void;
  /** The bytes the store takes on disk (with its WAL); null: it isn't on disk. */
  size(): number | null;
  close(): void;
}
