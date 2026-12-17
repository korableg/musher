/**
 * What `status` tells of a run, read from the store alone — its row and its last checkpoint, with the view the
 * scenario gave for it — so it works with a scenario that doesn't load. The scenario's data is opaque: `status --json`
 * shows it as base64.
 */

import { END, type RunEnding } from '../core/events.ts';
import { shellQuote } from '../core/shell.ts';
import type { Workspace } from '../flow/actions/git.ts';
import type { FormRequest } from '../flow/form.ts';
import type { Table } from '../scenario/visit.ts';
import type { ErrorGroup } from './error_history.ts';
import type { RunStatus, Store } from './store.ts';

export interface RunId {
  readonly id: string;
}

export interface RunKey {
  readonly key: string;
}

/** Raw CLI input can name either. A selected run stays pinned to its id even if it is deleted. */
export type RunRef = string | RunId | RunKey;

export function runName(ref: RunRef): string {
  return typeof ref === 'string' ? ref : 'id' in ref ? ref.id : ref.key;
}

/** A run as `status` lists it. */
export interface RunInfo extends RunId {
  key: string | null;
  flow: string;
  scenario: string | null; // the real musher.yaml it started with (null: a run older than that)
  dry_run: boolean | null; // started with --dry-run: resumed only with it (null: a run older than that, unknown)
  request: string; // what it started with (`RunInput.request`)
  node: string | null; // where it stands: the node it waits on or runs next; null when done
  status: RunStatus;
  /**
   * How a done run is over: `result` "done" — its work finished, "stopped" — the developer stopped it (a gate's abort,
   * a rejected plan); `node` the step whose checkpoint ended it. Null while it isn't done.
   */
  ending: RunEnding | null;
  error: string | null;
  created: string;
  updated: string;
}

/**
 * The command that goes on with a run (`which`: its key or id): `musher resume <which>`, with `--dry-run` for a dry
 * run's (`RunInfo.dry_run`: a run is resumed in its mode; null — unknown, none). The key is the scenario's, any text:
 * shell-quoted where needed (`shellQuote`), the command is one to copy.
 */
export function resumeCommand(which: string, dryRun: boolean | null): string {
  return `musher resume ${dryRun === true ? '--dry-run ' : ''}${shellQuote(which)}`;
}

export interface RunDetail extends RunInfo {
  errors?: ErrorGroup[];
  repo: string; // the repo it started in
  data: string | null; // its last checkpoint's data, base64 (null: none, or a run of an older musher)
  workspace: Workspace | null; // the worktree it works in now (its last checkpoint's view); null before it has one
  waiting: FormRequest | null;
  skip: string[];
  routes: string[]; // --route it started with
  /** What the run did (a loop's items) as the scenario's view of its last checkpoint has it; null: none. */
  summary: Table | null;
}

/** An exact id wins a collision with a scenario-defined key. */
export function resolveRun(store: Store, which: RunRef): string | undefined {
  if (typeof which !== 'string') {
    if ('id' in which) return store.getRun(which.id)?.id;
    return store.aliasRuns(which.key).at(-1);
  }
  return store.getRun(which)?.id ?? store.aliasRuns(which).at(-1);
}

/** Every run, the latest first: by `updated`, ties by creation. */
export function listRuns(store: Store): RunInfo[] {
  const order = new Map(store.listRuns().map((run, i) => [run.id, i]));
  return [...order.keys()]
    .map((id) => runInfo(store, id))
    .filter((info): info is RunInfo => info !== undefined)
    .sort((a, b) => b.updated.localeCompare(a.updated) || (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0));
}

export function runInfo(store: Store, id: string): RunInfo | undefined {
  const run = store.getRun(id);
  if (run === undefined) return undefined;
  const checkpoint = store.lastCheckpoint(id);
  const at = checkpoint?.node ?? null;
  const node = run.waiting?.node ?? (at === END ? null : at);
  const { key, flow, scenario, dry_run, request, status, ending, error, created, updated } = run;
  return { id, key, flow, scenario, dry_run, request, node, status, ending, error, created, updated };
}

/** The run with its last checkpoint's data and view. */
export function runDetail(store: Store, id: string): RunDetail | undefined {
  const info = runInfo(store, id);
  const run = store.getRun(id);
  if (info === undefined || run === undefined) return undefined;
  const checkpoint = store.lastCheckpoint(id);
  const data = checkpoint?.data ?? null;
  return {
    ...info,
    repo: run.repo,
    data: data === null ? null : Buffer.from(data).toString('base64'),
    workspace: checkpoint?.view?.workspace ?? null,
    waiting: run.waiting?.form ?? null,
    skip: run.skip,
    routes: run.routes,
    summary: checkpoint?.view?.summary ?? null,
  };
}

/** Every worktree the run created (shown before discarding it). */
export function runWorktrees(store: Store, id: string): Workspace[] {
  return store.getRun(id)?.worktrees ?? [];
}
