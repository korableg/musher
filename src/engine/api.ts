/**
 * The engine as its clients use it (the CLI, `--jsonl`, the scenario's tests): start a run, resume one, list them,
 * discard one. `start` and `resume` give the run's events as an async iterable that ends with exactly one of
 * `waiting` (the form to answer), `done`, `failed` or `interrupted`; a refusal (no such run, a flow gone from the
 * scenario, a changed graph, a dry run resumed live or the reverse, an answer that doesn't fit the form) is thrown
 * while iterating, before any event.
 *
 * The events are the engine's to give (`stream.ts`): redacted, stamped with the run and their number in the
 * start/resume (`RunEvent`), the same to the iterator and to every `subscribe`r — any number of clients of this
 * process. The engine keeps the status of the start/resume going on (`snapshot()`, `src/status/`) from the same events.
 *
 * The developer's side of the run going on is the engine's too, for whichever client asks: their messages to the
 * agents and to the supervisor (`message()`, `recipients()`), skipping the node at work (`skip()`; `canSkip()`:
 * whether it would), pausing the run (`pause()`/`unpause()`), stopping it (`interrupt()`) — each told to every client
 * as events (`developer_message`,
 * `dialog_changed`, `paused`, `unpaused`, the supervisor's `info`). And the files they give beside their text: an
 * image pasted, a file dropped (`attach()`, `forget()`): a token in the text, the file the engine's
 * (`engine/attachments.ts`).
 *
 * Runs are found by exact id first, then by key: a run that got a key (a ticket) is `resume <key>`; several runs of one key → the
 * latest; a run that gets a key some unfinished run already has is told about it (it goes on separately).
 *
 * The scenario is loaded only when a run starts or resumes (`load()`): the process of musher.yaml's `scenario:`
 * started and described (it lives until `close()`). `status`, `detail`, `view`, `journal` and `discard` read the store
 * alone — the scenario's view is stored with every checkpoint, musher's journal of the run beside them — so they work
 * with a scenario that doesn't load (`runs.ts`).
 */

import { join } from 'node:path';
import { supervisorSpec } from '../config/agents.ts';
import { readSecrets } from '../config/env.ts';
import { dryRunScriptPath, type Settings } from '../config/settings.ts';
import type { Attachment } from '../core/attachments.ts';
import { errorMessage } from '../core/errors.ts';
import {
  DeveloperMessage,
  DialogChanged,
  Info,
  Paused,
  Unpaused,
  type EventSink,
  type RunEvent,
} from '../core/events.ts';
import { EventQueue } from '../core/queue.ts';
import { Templates } from '../core/template.ts';
import type { Workspace } from '../flow/actions/git.ts';
import { FormError, type Answer } from '../flow/form.ts';
import { RunWorkspace } from '../git/worktree.ts';
import { DryRunProvider, loadScript, type DryRunScript } from '../provider/dry_run.ts';
import { addressed, Interventions } from '../provider/interventions.ts';
import type { AgentRunner, ProviderFactory } from '../provider/runner.ts';
import type { ScenarioBinding, ScenarioPeer } from '../scenario/session.ts';
import type { Described } from '../scenario/visit.ts';
import { StatusTracker, type StatusSnapshot } from '../status/index.ts';
import { Attachments, type AttachSource } from './attachments.ts';
import { errorHistory, HISTORY_KINDS, type ErrorOptions, type ErrorReport } from './error_history.ts';
import { FlowError, RunMissing } from './errors.ts';
import { Executor, newRunId, scenarioMismatch, type RunEnd, type SkipResult } from './executor.ts';
import { ownerAlive, RunBusy } from './lease.ts';
import { RunMaintenance, type PruneReport } from './maintenance.ts';
import { Redactor } from './redact.ts';
import { journalText } from './run_journal.ts';
import { AGENTS_LOG, Runners, type RunnerFactory } from './runners.ts';
import {
  listRuns,
  resolveRun,
  resumeCommand,
  runDetail,
  runName,
  runWorktrees,
  type RunDetail,
  type RunInfo,
  type RunRef,
} from './runs.ts';
import { loadScenario, type LoadedScenario } from './scenario.ts';
import { SqliteStore } from './sqlite_store.ts';
import type { ErrorRun, JournalEntry, Owner, RunRecord, Store } from './store.ts';
import { Outlet } from './stream.ts';
import { activity, SOURCE, Supervisor, type RunView } from './supervisor.ts';

export interface OpenOptions {
  settings: Settings;
  /** The scenario in-process (tests) instead of musher.yaml's `scenario:` process; loaded when a run starts or resumes. */
  scenario?: () => ScenarioPeer;
  /**
   * `--route node:outcome:field=value`, as typed: the scenario applies them (tests, experiments). A new run keeps them;
   * a resume with others is refused.
   */
  routes?: readonly string[];
  /** Default: `<state dir>/runs.sqlite`. */
  store?: Store;
  /** The agents' runner for one `start`/`resume`, given its event sink; overrides `providers`, no interventions. */
  runner?: RunnerFactory;
  /**
   * The provider of each provider name (the sbx router's, for real agents). Default: in a dry run the canned agents
   * of musher.dry-run.yaml. Each wrapped with the interventions.
   */
  providers?: ProviderFactory;
  /**
   * The developer's messages to running agents (default: the engine's own; tests give theirs); its remarks go to the
   * scenario of the run going on.
   */
  interventions?: Interventions;
  /**
   * What the developer says that holds for the rest of the run (the supervisor's remarks), as it comes: `deliver` gets
   * each while a start/resume goes on; the function returned unsubscribes. Default: the interventions' (`onRemark`).
   */
  remarks?: (deliver: (text: string) => void) => () => void;
  /** Seconds a canned agent takes (the dry run's pacing; 0 in tests). */
  dryRunDelay?: number;
  /** The dry run's canned answers instead of musher.dry-run.yaml's (tests). */
  script?: DryRunScript;
}

/** Who a developer's message is for: an agent at work (its label), the supervisor, or every agent at work. */
export type Addressee = { agent: string } | 'supervisor' | 'everyone';

/** Where a developer's message went. */
export type MessageResult =
  | { kind: 'direct'; to: string[]; text: string } // to these agents ("" — back to their task)
  | { kind: 'supervisor' } // it routes the message; its answer comes as `info` events of source `supervisor`
  | { kind: 'refused'; reason: string };

/** `pause()` / `unpause()`: done (the latest node that started), or why not. */
export type PauseResult = { node: string | null } | { refused: string };

/** A run's worktree as `discard` takes it: with the branch it was switched to since (null: none), gone with it. */
export type DiscardedWorktree = Workspace & { switched: string | null };

interface StartRun {
  request?: string;
  repo: string;
  flow?: string; // default: the scenario's default
  signal?: AbortSignal; // Ctrl-C: the run stops `interrupted`, resumable
}

/** The start/resume going on. */
interface Drive {
  executor: Executor;
  out: Outlet;
  node: () => string | null; // the latest node that started
  stop: AbortController; // `interrupt()`
  signal: AbortSignal; // the client's and `stop`'s
}

/** How long a start/resume's end waits for the supervisor's answers in flight (its providers close after). */
const SETTLE_MS = 1500;

const NOT_RUNNING = 'прогон сейчас не идёт';

export class Engine {
  private readonly runners: Runners;
  private readonly maintenance: RunMaintenance;
  private readonly commandCalls = new Map<string, number>(); // dry-run command answers by call number, per process
  private drive: Drive | null = null; // the start/resume going on
  private outlet: Outlet | null = null; // the latest start/resume's: where the supervisor's events go
  private latest: string | null = null; // the latest start/resume's run: what the supervisor reads
  private tracker: StatusTracker | null = null; // the status of the start/resume going on
  private readonly listeners = new Set<(event: RunEvent) => void>();
  private readonly hub: Interventions;
  private readonly shelf: Attachments; // the developer's attachments
  private readonly supervisor: Supervisor | null; // musher.yaml `supervisor:`, one for all start/resumes
  private dialog = ''; // who ran and waited when last told (`DialogChanged`)
  private readonly script: DryRunScript;
  private loaded: LoadedScenario | null = null; // the scenario's session and what it described, closed with the engine
  private loading: Promise<LoadedScenario> | null = null;
  /** The sandbox's secrets kept out of every event a client gets. */
  private readonly redactor: Redactor;

  private constructor(
    readonly settings: Settings,
    readonly store: Store,
    private readonly opts: OpenOptions,
  ) {
    this.script = opts.script ?? (settings.dryRun ? loadScript(dryRunScriptPath(settings.config)) : {});
    // one dry-run provider per engine: its call counters are per process
    const dryRun = new DryRunProvider(this.script, (opts.dryRunDelay ?? 0) * 1000, (text) => this.redactor.text(text));
    this.hub = opts.interventions ?? new Interventions();
    this.hub.subscribe(() => this.dialogChanged());
    this.shelf = new Attachments(settings.stateDir, store);
    this.redactor = new Redactor(Object.values(readSecrets(settings.config.runtime.sbx.secrets)));
    this.runners = new Runners(settings, {
      runner: opts.runner,
      providers: opts.providers,
      interventions: this.hub,
      dryRun,
      attachments: this.shelf,
      redact: (text) => this.redactor.text(text),
    });
    this.maintenance = new RunMaintenance(store, this.runners, this.shelf);
    this.supervisor = this.supervisorOf(settings);
  }

  static async open(opts: OpenOptions): Promise<Engine> {
    const store = opts.store ?? SqliteStore.open(opts.settings.stateDir);
    return new Engine(opts.settings, store, opts);
  }

  /** What the scenario described: its process started on the first call; `FlowError` when it fails. */
  async load(): Promise<Described> {
    if (this.loaded !== null) return this.loaded.described;
    this.loading ??= loadScenario(
      this.settings,
      this.opts.scenario,
      (text) => this.redactor.text(text),
      () => ({ runId: this.drive === null ? null : this.latest, node: this.drive?.node() ?? null }),
    );
    try {
      this.loaded = await this.loading;
    } finally {
      this.loading = null;
    }
    return this.loaded.described;
  }

  /** The flows once loaded (`load()`, or a start/resume did it). */
  get described(): Described {
    if (this.loaded === null) throw new FlowError('the scenario is not loaded yet: await engine.load()');
    return this.loaded.described;
  }

  /** A new run of a flow. */
  start(run: StartRun): AsyncIterable<RunEvent> {
    return this.stream(async (outlet) => {
      const described = await this.load();
      const name = run.flow ?? described.default;
      if (!(name in described.flows))
        throw new FlowError(`нет графа ${name}; есть: ${Object.keys(described.flows).join(', ')}`);
      const request = run.request === undefined ? undefined : this.shelf.claim(run.request);
      const id = newRunId(this.store);
      const routes = this.opts.routes ?? [];
      return this.withRunner(id, name, run.repo, outlet(id, request ?? ''), run.signal, (executor) =>
        executor.start({ request, repo: run.repo, id, skip: this.settings.skip, routes }),
      );
    });
  }

  /**
   * Goes on with a run (by id or key) on the flow it started with. Waiting on a form: `answer` answers it, no answer
   * yields the form again. A failed or interrupted run runs its node again. A run is resumed in the mode it started
   * in: a dry run by a dry-run engine only, a live one by a live one (a run of an older musher, its mode unknown, by
   * either) — refused before the scenario is loaded.
   */
  resume(which: RunRef, answer?: Answer, opts: { signal?: AbortSignal } = {}): AsyncIterable<RunEvent> {
    return this.stream(async (outlet) => {
      const run = this.requireRun(which);
      const { id } = run;
      const other = scenarioMismatch(run, this.settings.config.path);
      if (other) throw new FlowError(other);
      const owner = this.owner({ id });
      if (owner !== null) throw new RunBusy(id, owner); // before the sandbox starts; the executor's claim decides
      // the mode before the scenario loads: its process's failure or a flow gone would hide the reason
      if (run.dry_run !== null && run.dry_run !== this.settings.dryRun) {
        throw new FlowError(
          `прогон ${id} начат ${run.dry_run ? 'с' : 'без'} --dry-run: ${resumeCommand(id, run.dry_run)}`,
        );
      }
      if (!(run.flow in (await this.load()).flows)) {
        throw new FlowError(
          `графа ${run.flow}, с которым начат прогон ${id}, больше нет в сценарии — ` +
            'верни его или начни заново: musher run',
        );
      }
      const routes = this.opts.routes ?? [];
      if (routes.length && JSON.stringify(routes) !== JSON.stringify(run.routes)) {
        const started = run.routes.length ? `с --route ${run.routes.join(' ')}` : 'без --route';
        throw new FlowError(`прогон ${id} начат ${started}: продолжай с теми же или без`);
      }
      const claimed = answer === undefined ? undefined : this.claimed(answer);
      const out = outlet(id, run.request);
      return this.withRunner(id, run.flow, run.repo, out, opts.signal, (executor) => executor.resume(id, claimed));
    });
  }

  /**
   * Every event of every start/resume of this engine from now on, as their iterators give them; the function returned
   * stops it. A listener that throws doesn't stop the run.
   */
  subscribe(listener: (event: RunEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** The status of the start/resume going on, as its events so far make it; null when none goes on. */
  snapshot(): StatusSnapshot | null {
    return this.tracker?.current ?? null;
  }

  /** Every run, the latest first. */
  status(): RunInfo[];
  /** One run (by id or key), or undefined. */
  status(which: RunRef): RunDetail | undefined;
  status(which?: RunRef): RunInfo[] | RunDetail | undefined {
    if (which === undefined) return listRuns(this.store).map((run) => this.maskError(run));
    const id = this.resolve(which);
    const detail = id === undefined ? undefined : runDetail(this.store, id);
    return detail && this.maskError(detail);
  }

  private maskError<T extends Pick<RunInfo, 'error'>>(run: T): T {
    return run.error ? { ...run, error: this.redact(run.error) } : run;
  }

  /** One run (by id or key) with its summary as the scenario last showed it (`status(which)`); undefined: none such. */
  async detail(which: RunRef): Promise<RunDetail | undefined> {
    const detail = this.status(which);
    if (!detail) return undefined;
    const { errors } = this.errorReport(detail, {});
    if (errors.length) detail.errors = errors;
    return detail;
  }

  errors(options: ErrorOptions = {}): ErrorReport[] {
    if (options.run !== undefined) {
      return [this.errorReport(this.requireRun(options.run), options)];
    }
    const limit = options.limit ?? 10;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new FlowError('--limit должен быть положительным целым числом');
    return this.store.recentRuns(limit).map((run) => this.errorReport(run, options));
  }

  private errorReport(run: ErrorRun, options: ErrorOptions): ErrorReport {
    const outcomes: ErrorReport['outcomes'] = options.outcomes ? [] : undefined;
    const id = this.redactor.text(run.id);
    const key = run.key === null ? null : this.redactor.text(run.key);
    const errors = errorHistory(this.safeJournal(run.id, HISTORY_KINDS), outcomes);
    if (run.status === 'failed' && run.error && !errors.some((g) => g.state === 'unresolved')) {
      // Before the journal, only the current failure was recorded.
      errors.push({
        node: null,
        category: 'unknown',
        error: this.redact(run.error),
        attempts: [{ kind: 'failed', ts: run.updated }],
        state: 'unresolved',
      });
    }
    return { id, key, errors: options.unresolved ? errors.filter((g) => g.state === 'unresolved') : errors, outcomes };
  }

  /** The runs not done yet, the latest first: what `resume` without an argument picks from. */
  unfinished(): RunInfo[] {
    return this.status().filter((run) => run.status !== 'done');
  }

  private requireRun(which: RunRef): RunRecord {
    const id = this.resolve(which);
    const run = id === undefined ? undefined : this.store.getRun(id);
    if (!run) throw new RunMissing(this.redact(runName(which)));
    return run;
  }

  /** Resolve a user reference. Exact ids take priority over keys. */
  resolve(which: RunRef): string | undefined {
    return resolveRun(this.store, which);
  }

  /**
   * The run gone: its worktrees and branches (its commits with them), its state, its keys. Returns the worktrees.
   * A worktree another run took over too (`reuse`) stays with that run. Refused (`RunBusy`) while another live process
   * drives the run.
   */
  async discard(which: RunRef): Promise<Workspace[]> {
    return this.maintenance.discard(this.requireRun(which).id);
  }

  /** The live process driving the run now (by id or key), or null. */
  owner(which: RunRef): Owner | null {
    const id = this.resolve(which);
    const owner = id === undefined ? null : this.store.owner(id);
    return owner !== null && ownerAlive(owner) ? owner : null;
  }

  /**
   * The state cleaned by hand (`musher prune`): the done runs (finished or stopped) not updated for `olderThan` ms
   * removed with everything of theirs, their attachments' files too — a run a live process drives is left —, every
   * other run's checkpoints but the last, then the file's space given back (VACUUM) unless another live process drives
   * a run or the file is busy. Never the unfinished runs: `discard` removes those. `dryRun`: what it would do, nothing
   * changed. Nothing calls it by itself.
   */
  async prune(olderThan: number, opts: { dryRun?: boolean; now?: Date } = {}): Promise<PruneReport> {
    return this.maintenance.prune(olderThan, opts);
  }

  /**
   * Every worktree the run created, with the branch it was switched to since (`switched`, null: none) — `discard`
   * removes that one too. To show before discarding the run.
   */
  async worktrees(which: RunRef): Promise<DiscardedWorktree[]> {
    const id = this.resolve(which);
    const trees = id === undefined ? [] : runWorktrees(this.store, id);
    return Promise.all(
      trees.map(async (tree) => ({
        ...tree,
        switched: await new RunWorkspace(tree.repo, tree.name, tree.branch).switchedTo(),
      })),
    );
  }

  /** The store closed, and the scenario's process ended (its channel closed, SIGTERM, SIGKILL after 8 s). */
  async close(): Promise<void> {
    this.store.close();
    const scenario = this.loaded;
    this.loaded = null;
    await scenario?.close();
  }

  private async withRunner(
    id: string,
    name: string,
    repo: string,
    out: Outlet,
    given: AbortSignal | undefined,
    go: (executor: Executor) => Promise<RunEnd>,
  ): Promise<RunEnd> {
    let node: string | null = null;
    const sink: EventSink = (event) => {
      if (event.kind === 'node_started') node = event.node;
      out.emit(event);
    };
    const stop = new AbortController();
    const signal = given ? AbortSignal.any([given, stop.signal]) : stop.signal;
    const binding = await this.loaded!.session.bind((prepared) => {
      this.redactor.add(Object.values(prepared.secret));
      const names = [...Object.keys(prepared.env), ...Object.keys(prepared.secret)];
      if (names.some((name) => this.settings.config.runtime.sbx.secrets.includes(name)))
        throw new FlowError('scenario runtime environment conflicts with configured secrets');
    });
    const runtimeEnvironment = () => binding.runtimeEnvironment();
    const runner = this.runners.forRun(
      sink,
      id,
      repo,
      runWorktrees(this.store, id).flatMap((tree) => [tree.repo, tree.workdir]),
      runtimeEnvironment,
    );
    await runner.open?.();
    let finalized = false;
    let detached = false;
    const detach = async () => {
      if (detached) return;
      detached = true;
      this.drive = null;
      binding.release();
      await runner.close?.();
    };
    const executor = this.executor(name, binding, sink, runner, signal, async (assertOwned) => {
      finalized = true;
      this.drive = null;
      try {
        await this.supervisor?.settle(SETTLE_MS);
      } finally {
        assertOwned();
        try {
          await detach();
        } finally {
          assertOwned();
          if (this.store.getRun(id)?.status === 'done') await this.runners.remove(id, assertOwned);
          else await this.runners.stop(id, assertOwned);
        }
      }
    });
    this.drive = { executor, out, node: () => node, stop, signal };
    this.latest = id;
    this.dialog = JSON.stringify([this.hub.running, this.hub.waiting]);
    try {
      return await go(executor);
    } finally {
      try {
        if (!finalized) await this.supervisor?.settle(SETTLE_MS);
      } finally {
        try {
          await detach();
        } finally {
          out.release();
        }
      }
    }
  }

  /** Passes by the node at work in the start/resume going on (`Executor.skip`). */
  skip(): SkipResult {
    return this.drive?.executor.skip() ?? { refused: NOT_RUNNING };
  }

  /** Whether `skip()` would pass by the node at work now (the scenario's `can_skip` for it): a client offers it then. */
  canSkip(): boolean {
    return this.drive?.executor.canSkip() ?? false;
  }

  /** Stops the start/resume going on, as its `signal` would (`interrupted`, resumable); false — none goes on. */
  interrupt(): boolean {
    if (this.drive === null) return false;
    this.drive.stop.abort();
    return true;
  }

  /**
   * Pauses the start/resume going on: its agents' turns are stopped (what a turn had not said yet is lost; each goes
   * on in its session later), no node, agent call or command starts until `unpause()` — a command running goes on.
   * `interrupt()` and the client's signal stop it as ever; `skip()` passes by the node at work (the run stays paused).
   */
  pause(): PauseResult {
    const drive = this.drive;
    if (drive === null || drive.out.ended) return { refused: NOT_RUNNING };
    if (!drive.executor.hold()) return { refused: 'прогон уже на паузе' };
    this.hub.pauseAll();
    const node = drive.node();
    drive.out.emit(new Paused(node));
    return { node };
  }

  /** The paused start/resume goes on: its agents from where they stopped (after a talk with the developer, if any). */
  unpause(): PauseResult {
    const drive = this.drive;
    if (drive === null || drive.out.ended) return { refused: NOT_RUNNING };
    if (!drive.executor.held) return { refused: 'прогон не на паузе' };
    const node = drive.node();
    drive.out.emit(new Unpaused(node));
    this.hub.continueAll();
    drive.executor.release();
    return { node };
  }

  /** Whether the start/resume going on is paused. */
  get paused(): boolean {
    return this.drive?.executor.held ?? false;
  }

  /**
   * The agents at work a message can go to (`message(text, {agent})`), by label: the current one first — the one
   * waiting for the developer's reply, else the one that said something last, else the last started.
   */
  recipients(): string[] {
    return this.drive === null ? [] : this.hub.recipients();
  }

  /**
   * A message of the developer to the start/resume going on. `to` given: to that agent, the supervisor, or every agent
   * at work; else the engine's choice — `@agent text` to that agent; to the agents waiting for a reply; to the
   * supervisor (musher.yaml `supervisor:`); without one, to every agent at work. Empty text: the waiting agents go back
   * to their task. Every client sees it delivered (`developer_message`) and the supervisor's answer (`info`).
   */
  message(raw: string, to?: Addressee): MessageResult {
    const drive = this.drive;
    if (drive === null || drive.out.ended) return { kind: 'refused', reason: NOT_RUNNING };
    let text: string;
    try {
      text = this.shelf.claim(raw).trim();
    } catch (error) {
      return { kind: 'refused', reason: errorMessage(error) };
    }
    const supervisor = this.supervisor;
    const supervisorsByDefault =
      to === undefined && supervisor !== null && text && !text.startsWith('@') && !this.hub.waiting.length;
    if (to === 'supervisor' || supervisorsByDefault) {
      if (supervisor === null) return { kind: 'refused', reason: 'supervisor не задан в musher.yaml' };
      if (!text) return { kind: 'refused', reason: 'сообщение пустое' };
      drive.out.emit(new DeveloperMessage([SOURCE], text, 'supervisor'));
      supervisor.handle(text).catch((error: unknown) => this.outlet?.emit(new Info(SOURCE, errorMessage(error), true)));
      return { kind: 'supervisor' };
    }
    let targets: string[] | undefined;
    if (to === undefined || (to === 'everyone' && !text)) targets = undefined;
    else if (to === 'everyone') targets = this.hub.running;
    else targets = [to.agent];
    const sent = this.hub.send(text, targets);
    if (!sent.to.length) return { kind: 'refused', reason: this.undelivered(text, to) };
    drive.out.emit(new DeveloperMessage(sent.to, sent.text, 'direct'));
    return { kind: 'direct', ...sent };
  }

  /**
   * A file for the developer's text — copied into the state dir; its token (`tokenOf(attachment.id)`) is what the
   * text carries: the task, a form's answer, a message. It becomes the run's when a run's agent first gets it (in its
   * prompt); till then `forget` drops it. A path that isn't a readable file is refused (`FlowError`). The text may
   * also name a file by its path, `[attachment:/abs/path]`: `start`, `resume` and `message` attach it so.
   */
  attach(source: AttachSource): Attachment {
    return this.shelf.add(source);
  }

  /** An attachment by its id (a client shows its token masked: `masked()`); undefined — none such. */
  attachment(id: string): Attachment | undefined {
    return this.shelf.get(id);
  }

  /** The attachments of a run (by id or key), oldest first. */
  attachments(which: RunRef): Attachment[] {
    const id = this.resolve(which);
    return id === undefined ? [] : this.shelf.list(id);
  }

  /** An attachment given to no run yet dropped (its token left the text unsent); false: none such, or a run's. */
  forget(id: string): boolean {
    return this.shelf.forget(id);
  }

  /** The answer with the files its texts name by path attached (`claim`); a file that can't be is a `FormError`. */
  private claimed(answer: Answer): Answer {
    const claim = <T>(value: T): T => (typeof value === 'string' ? (this.shelf.claim(value) as T) : value);
    try {
      return {
        ...answer,
        ...(typeof answer.comment === 'string' && { comment: claim(answer.comment) }),
        ...(Array.isArray(answer.answers) && {
          answers: answer.answers.map((a) => ('text' in a ? { text: claim(a.text) } : a)),
        }),
        ...(answer.values && {
          values: Object.fromEntries(Object.entries(answer.values).map(([key, value]) => [key, claim(value)])),
        }),
      };
    } catch (error) {
      if (!(error instanceof FlowError)) throw error;
      throw new FormError(error.message);
    }
  }

  /** Why a message reached no agent. */
  private undelivered(text: string, to: Exclude<Addressee, 'supervisor'> | undefined): string {
    const name = to === undefined ? addressed(text)?.name : to === 'everyone' ? undefined : to.agent;
    const running = this.hub.running.join(', ');
    if (name) return `нет агента ${name}${running ? ` (работают: ${running})` : ''}`;
    return text ? 'сейчас нет работающего агента' : 'никто не ждёт ответа';
  }

  /**
   * The run's supervisor (musher.yaml `supervisor:`), null without one. It reads the latest start/resume's run as of
   * its last node (`view`) and works on that start/resume's providers (`Runners.forSupervisor`: refused outside one);
   * its events go where the start/resume's go.
   */
  private supervisorOf(settings: Settings): Supervisor | null {
    const config = settings.config.supervisor;
    if (config === null) return null;
    const sink: EventSink = (event) => this.outlet?.emit(event);
    return new Supervisor({
      spec: supervisorSpec(config),
      prompt: config.prompt ?? null,
      hub: this.hub,
      runner: this.runners.forSupervisor(sink),
      templates: new Templates(settings.config.baseDir),
      view: () => (this.latest ? this.view({ id: this.latest }) : Promise.resolve(null)),
      node: () => this.drive?.node() ?? null,
      sink,
      signal: () => this.drive?.signal ?? null,
    });
  }

  /** Who runs and who waits, told to the start/resume going on when it changed. */
  private dialogChanged(): void {
    const out = this.drive?.out;
    if (out === undefined || out.ended) return;
    const running = this.hub.running;
    const waiting = this.hub.waiting;
    const now = JSON.stringify([running, waiting]);
    if (now === this.dialog) return;
    this.dialog = now;
    out.emit(new DialogChanged(running, waiting));
  }

  private executor(
    name: string,
    binding: ScenarioBinding,
    sink: EventSink,
    runner: AgentRunner,
    signal?: AbortSignal,
    finalize?: (assertOwned: () => void) => Promise<void>,
  ): Executor {
    const hub = this.hub;
    const loaded = this.loaded;
    if (loaded === null) throw new FlowError('the scenario is not loaded yet: await engine.load()');
    return new Executor(name, binding, {
      settings: this.settings,
      store: this.store,
      runner,
      sink,
      signal,
      finalize,
      onAlias: (id, key) => this.announceAlias(sink, id, key),
      commands: this.script.commands ?? {},
      commandCalls: this.commandCalls,
      redactor: this.redactor,
      log: { path: join(this.settings.stateDir, AGENTS_LOG), redact: (text: string) => this.redactor.text(text) },
      remarks: this.opts.remarks ?? ((deliver) => hub.onRemark(deliver)),
    });
  }

  /**
   * What the supervisor's prompt sees of the run (by id or key) now — `workspace` (the last checkpoint's view's),
   * `params` and musher's journal of it (`journalText`, with known secrets masked) — and where it works (the workspace, else the run's
   * repo); null: no such run.
   */
  async view(which: RunRef): Promise<RunView | null> {
    const id = this.resolve(which);
    const run = id === undefined ? undefined : this.store.getRun(id);
    if (id === undefined || run === undefined) return null;
    const workspace = this.store.lastCheckpoint(id)?.view?.workspace ?? null;
    const request = this.redactor.text(run.request);
    const key = run.key === null ? null : this.redactor.text(run.key);
    const journal = journalText({ request, key }, this.safeJournal(id));
    return {
      vars: {
        workspace: this.redactor.display(workspace) as typeof workspace,
        params: this.redactor.display(this.settings.params) as typeof this.settings.params,
        journal,
      },
      cwd: workspace?.workdir ?? run.repo,
    };
  }

  private safeJournal(id: string, kinds?: readonly JournalEntry['body']['kind'][]): JournalEntry[] {
    return this.store.journal(id, kinds).map((entry) => ({
      ...entry,
      node: entry.node === null ? null : this.redactor.text(entry.node),
      body: this.redactor.journal(entry.body),
    }));
  }

  /** The journal oldest first; legacy rows are masked with credentials known to this process. */
  journal(which: RunRef): JournalEntry[] | undefined {
    const id = this.resolve(which);
    return id === undefined || this.store.getRun(id) === undefined ? undefined : this.safeJournal(id);
  }

  /** A text with the sandbox's secrets masked, as every event a client gets is. */
  redact(text: string): string {
    return this.redactor.text(text);
  }

  /** Aliases are already durable when their hints reach the frontend. */
  private announceAlias(sink: EventSink, id: string, key: string): void {
    if (key === id || this.resolve(key) !== id) return;
    const resume = resumeCommand(key, this.settings.dryRun);
    sink(new Info('musher', `прогон ${id} — это ${key}: продолжить потом — ${resume}`));
    for (const other of this.store.aliasRuns(key)) {
      if (other === id) continue;
      const run = this.store.getRun(other);
      if (run !== undefined && run.status !== 'done') {
        const apart = `у ${key} есть незавершённый прогон ${other} — этот идёт отдельно`;
        sink(new Info('musher', `${apart}; тот: ${resumeCommand(other, run.dry_run)}`, true));
      }
    }
  }

  /**
   * The events of one start/resume as they come; the work's error (a refusal) is thrown at the end of them. The work
   * takes its outlet once it knows the run (`outlet(run, request)`); the outlet (`stream.ts`) does the rest: the status
   * (`snapshot()`), the supervisor's notes, the subscribers, the iterator. The end is held back until the work is
   * over, so the iterator's last event is it.
   */
  private async *stream(
    work: (outlet: (run: string, request: string) => Outlet) => Promise<RunEnd>,
  ): AsyncGenerator<RunEvent> {
    const queue = new EventQueue<RunEvent>();
    let tracker: StatusTracker | null = null;
    let mine: Outlet | null = null;
    const outlet = (run: string, request: string): Outlet => {
      const status = new StatusTracker(request, {
        keyOf: (id) => this.store.getRun(id)?.key ?? null,
        dryRun: this.settings.dryRun,
      });
      tracker = this.tracker = status;
      mine = this.outlet = new Outlet(run, {
        redact: (event) => this.redactor.event(event),
        status,
        note: (event) => {
          const line = activity(event);
          if (line) this.hub.note(line);
        },
        listeners: this.listeners,
        push: (event) => queue.push(event),
      });
      return mine;
    };
    const done = work(outlet).finally(() => {
      mine?.release();
      if (this.tracker === tracker) this.tracker = null;
      queue.close();
    });
    done.catch(() => undefined); // awaited below
    for await (const event of queue) yield event;
    await done;
  }
}
