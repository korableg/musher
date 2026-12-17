/**
 * The run loop. The scenario routes the run; the executor drives it through a session (`RunSession`: one per
 * start/resume): the scenario sends the step at hand's actions, the executor performs each and answers its result,
 * until the scenario sends the step's checkpoint — the outcome, its opaque data, the next step (or the run over: done
 * or stopped by the developer), the run's key and what a frontend shows — which it commits with the end of the step's
 * progress; the scenario goes on to the next step by itself. It stops on a form (`waiting`), when the run is over
 * (`done`, with how: its `ending`), on a step that fails (`failed`) or when the session's signal aborts
 * (`interrupted`), and ends the session then; `resume` opens a new one from the last checkpoint (its position and
 * data) — the step there runs again, with what its progress kept (agent answers and sessions, the form's decision).
 * A step fails when an action can't be performed (an agent call that failed, a command that couldn't run or didn't
 * finish, a git op that failed — a command's exit code is a result), on musher's own trouble or a call off the contract.
 *
 * Before the first action or checkpoint, even after `runtime`, any start error or INVALID_ARGUMENT on resume
 * (such as a changed graph) is a `FlowError` with nothing written. A start requires a checkpoint immediately
 * after `runtime`.
 *
 * The developer's remarks (the supervisor's) go to the scenario on musher's turn (an action pending) — one that comes
 * during the scenario's turn waits for the next — and stay with the run until a committed checkpoint took them: the
 * rest go again in the next session. The developer can pass by the step at work (`skip()`, Ctrl+S in the terminal)
 * when the scenario says it may be (`can_skip`): its work is aborted and the scenario gets `skip_now` instead of the
 * action's result. They can hold the run (`hold()`, the engine's pause): no step starts, and no agent call or command
 * of a step, until `release()`.
 *
 * musher keeps the run's journal as it goes (`run_journal.ts`: what its supervisor reads): the start, every agent's
 * answer, every command that ran and every line said (`RunContext`, `say`), the form's decision when `resume`
 * brings it, every remark as it comes, every checkpoint (in `commit`'s transaction) and a failure (an action that
 * couldn't be performed is only that). What a step's progress answers on a rerun (an agent's kept answer) is not
 * written again; commands and `say` that really run again are.
 *
 * One process drives a run at a time (`lease.ts`): `start`/`resume` hold the run's lease until they return. A run
 * deleted or taken over meanwhile stops with `RunLost` (thrown) before anything more of it is written.
 */

import { randomBytes } from 'node:crypto';
import { Code } from '@connectrpc/connect';
import type { Settings } from '../config/settings.ts';
import { errorMessage } from '../core/errors.ts';
import {
  Done,
  END,
  Failed,
  Info,
  Interrupted,
  NodeFinished,
  NodeStarted,
  nullSink,
  RunStarted,
  Waiting,
  type EventSink,
  type RunEnding,
} from '../core/events.ts';
import { deferred, type Deferred } from '../core/queue.ts';
import { shellQuote } from '../core/shell.ts';
import { decide, type Answer, type FormRequest } from '../flow/form.ts';
import { NodeFailure, Pause } from '../flow/node.ts';
import type { AgentRunner } from '../provider/runner.ts';
import type { RunResponse } from '../scenario/protocol.ts';
import type { RunSession } from '../scenario/run_session.ts';
import { ScenarioError, type ScenarioSession } from '../scenario/session.ts';
import {
  checkpointOf,
  MAX_ACTIONS,
  Position,
  Visit,
  wirePosition,
  type Checkpointed,
  type Result,
} from '../scenario/visit.ts';
import { RunContext, type Services } from './context.ts';
import { FlowError, RunMissing } from './errors.ts';
import { ownerAlive, RunLease, RunLost } from './lease.ts';
import { failureCategory, RunLifecycle } from './lifecycle.ts';
import { Redactor } from './redact.ts';
import { clip, REQUEST_MAX } from './run_journal.ts';
import { resumeCommand } from './runs.ts';
import type { RunRecord, Store } from './store.ts';

export type RunEnd =
  | { run: string; status: 'waiting'; node: string; form: FormRequest }
  | { run: string; status: 'done'; ending: RunEnding }
  | { run: string; status: 'failed'; node: string; error: string }
  | { run: string; status: 'interrupted'; node: string };

export interface ExecutorOptions {
  log?: Services['log'];
  redactor?: Redactor;
  finalize?: (assertOwned: () => void) => Promise<void>;
  settings: Settings;
  store: Store;
  runner: AgentRunner;
  sink?: EventSink;
  signal?: AbortSignal;
  /** `commands:` of musher.dry-run.yaml (dry runs answer scenario commands from it). */
  commands?: Readonly<Record<string, unknown>>;
  /** Dry-run command calls per node so far: one map per process, so a list of answers goes on across forms. */
  commandCalls?: Map<string, number>;
  /**
   * What the developer says that holds for the rest of the run (the supervisor's remarks), as it comes: `deliver`
   * gets each while the session goes on; the function returned unsubscribes.
   */
  remarks?: (deliver: (text: string) => void) => () => void;
  /** A new run's id (default `run-<time>`). */
  newId?: () => string;
  onAlias?: (id: string, key: string) => void;
}

/** `skip()`: the step passed by, or why it can't be. */
export type SkipResult = { node: string } | { refused: string };

interface StartOptions {
  request?: string;
  repo: string;
  id?: string;
  /** --skip: the steps the run passes by (default: the settings'). */
  skip?: readonly string[];
  /** --route as typed: the scenario reads them. */
  routes?: readonly string[];
}

/**
 * The session going on: whose turn it is, the remarks that wait for musher's turn, the ones sent during the step at
 * hand (its checkpoint takes them).
 */
interface Talk {
  run: string;
  lifecycle: RunLifecycle;
  session: RunSession;
  turn: boolean; // musher's: an action pending
  waiting: string[];
  sent: string[];
}

interface Execution extends Services {
  lifecycle: RunLifecycle;
}

export class Executor {
  private readonly services: Omit<Services, 'lease'>;
  private readonly redact: Redactor;
  private running: { position: Position; skip: AbortController } | null = null; // the step at work, to pass it by
  private holding: Deferred<void> | null = null; // held by the developer (`hold()`) until `release()`
  private talk: Talk | null = null; // the session going on
  private readonly sink: EventSink;

  constructor(
    readonly name: string,
    private readonly session: Pick<ScenarioSession, 'run'>,
    private readonly opts: ExecutorOptions,
  ) {
    const { settings } = opts;
    this.sink = opts.sink ?? nullSink;
    this.redact = opts.redactor ?? new Redactor();
    this.services = {
      runner: opts.runner,
      sink: this.sink,
      stateDir: settings.stateDir,
      log: opts.log,
      redactor: this.redact,
      dryRun: settings.dryRun,
      baseRef: settings.baseRef,
      signal: opts.signal ?? new AbortController().signal,
      commands: opts.commands ?? {},
      commandCalls: opts.commandCalls ?? new Map(),
      gate: (signal) => this.gate(signal),
    };
  }

  /** Holds the run: the next step, agent call or command waits for `release()` (what runs now goes on); false: held. */
  hold(): boolean {
    if (this.holding !== null) return false;
    this.holding = deferred();
    return true;
  }

  /** The hold over; false — the run isn't held. */
  release(): boolean {
    const holding = this.holding;
    if (holding === null) return false;
    this.holding = null;
    holding.resolve();
    return true;
  }

  get held(): boolean {
    return this.holding !== null;
  }

  /** Resolves at once, or — held — on `release()`; rejects with the signal's reason when it aborts first. */
  private async gate(signal: AbortSignal): Promise<void> {
    while (this.holding !== null) {
      signal.throwIfAborted();
      const released = this.holding.promise;
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        void released.then(() => {
          signal.removeEventListener('abort', abort);
          resolve();
        });
      });
    }
  }

  /** Passes by the step at work: its agents stopped, the scenario passes it by. A refusal says why (none, no route). */
  skip(): SkipResult {
    const running = this.running;
    if (running === null) return { refused: 'сейчас нет шага, который можно пропустить' };
    const { node, can_skip } = running.position;
    if (!can_skip) return { refused: `шаг ${node} нельзя пропустить: сценарий его не пропускает` };
    running.skip.abort();
    return { node };
  }

  /** Whether `skip()` would pass by the step at work now: there is one, and the scenario lets it be (`can_skip`). */
  canSkip(): boolean {
    return this.running?.position.can_skip ?? false;
  }

  /** A new run: the scenario's start — its data, the first step — kept as the run's first checkpoint. */
  async start(input: StartOptions): Promise<RunEnd> {
    const id = input.id ?? this.opts.newId?.() ?? newRunId(this.opts.store);
    const skip = [...(input.skip ?? this.opts.settings.skip)];
    const routes = [...(input.routes ?? [])];
    const request = input.request ?? '';
    const { repo } = input;
    let session: RunSession | null = null;
    try {
      session = await this.session
        .run({ run: id, input: { request, repo }, flow: this.name, skip, routes })
        .catch((error: unknown) => {
          throw new FlowError(this.redact.text(errorMessage(error)));
        });
      const first = await this.begin(session);
      this.redact.assertSafe([request, repo, this.name, skip, routes]);
      const lease = RunLease.acquire(this.opts.store, id, () => {
        const now = new Date().toISOString();
        const run: RunRecord = {
          id,
          key: first.key,
          flow: this.name,
          scenario: this.opts.settings.config.path,
          status: 'running',
          ending: null,
          error: null,
          waiting: null,
          skip,
          routes,
          dry_run: this.opts.settings.dryRun,
          request,
          repo,
          worktrees: [],
          remarks: [],
          created: now,
          updated: now,
        };
        this.opts.store.createRun(run, first.data, first.next, first.view, [
          {
            node: null,
            body: { kind: 'start', request: clip(request, REQUEST_MAX), repo, flow: this.name, key: first.key },
          },
        ]);
      });
      const opened = session;
      return await this.owned(lease, (services) => {
        this.sink(new RunStarted(id, this.name, false, first.view.stages, this.opts.settings.dryRun));
        if (first.key) this.opts.onAlias?.(id, first.key);
        return this.loop(id, services, opened, null);
      });
    } finally {
      await session?.end();
    }
  }

  /** The first message after runtime must be a checkpoint with the first step. */
  private async begin(session: RunSession): Promise<Checkpointed & { next: Position }> {
    let first: Checkpointed;
    try {
      const down = await session.next();
      if (down.kind.case !== 'checkpoint') throw new ScenarioError('scenario run: a start answered with an action');
      first = checkpointOf(down.kind.value);
      this.redact.assertSafe(first);
    } catch (error) {
      throw new FlowError(this.redact.text(errorMessage(error)));
    }
    const { next } = first;
    if (next === null) throw new FlowError(`${this.name}: the start gave no first step (the run ${first.ending})`);
    return { ...first, next };
  }

  /**
   * Goes on with a run. Waiting on a form: `answer` answers it (checked against the form; the run keeps waiting if it
   * doesn't fit), no answer shows the form again. A failed or interrupted run runs its step again.
   */
  async resume(id: string, answer?: Answer): Promise<RunEnd> {
    const { store } = this.opts;
    if (!store.getRun(id)) throw new RunMissing(this.redact.text(id));
    return this.owned(RunLease.acquire(store, id), async (services) => {
      const run = store.getRun(id);
      if (!run) throw new RunLost(`прогон ${id} удалён`);
      if (answer !== undefined && (run.status !== 'waiting' || run.waiting === null)) {
        throw new FlowError(`прогон ${id} не ждёт ответа на форму (он ${run.status}): ответ не принят`);
      }
      if (run.flow !== this.name) throw new FlowError(`run ${id} is of flow ${run.flow}, not ${this.name}`);
      const other = scenarioMismatch(run, this.opts.settings.config.path);
      if (other) throw new FlowError(other);
      if (run.status === 'done') return this.done(id, endingOf(run));
      const checkpoint = store.lastCheckpoint(id);
      if (checkpoint === undefined) throw new FlowError(`run ${id} has no checkpoint`);
      const kept = Position.nullable().safeParse(checkpoint.position);
      const { data } = checkpoint;
      if (!kept.success || (kept.data !== null && data === null))
        throw new FlowError(`прогон ${id} начат старым musher: начни новый прогон`);
      const position = kept.data;
      const pending = run.status === 'waiting' ? run.waiting : null;
      if (pending !== null && answer === undefined) {
        this.sink(new Waiting(id, pending.node, pending.form));
        return { run: id, status: 'waiting', node: pending.node, form: pending.form };
      }
      // throws FormError: the run keeps waiting
      const decision = pending !== null && answer !== undefined ? decide(pending.form, answer) : null;
      if (position === null || data === null) return this.done(id, endingOf(run));
      let session: RunSession | null = null;
      try {
        let opening: RunResponse | null = null;
        let failure: unknown = null;
        try {
          session = await this.session.run({
            run: id,
            input: { request: run.request, repo: run.repo },
            flow: run.flow,
            skip: run.skip,
            routes: run.routes,
            resume: { position: wirePosition(position), data },
          });
          opening = await session.next();
        } catch (error) {
          if (error instanceof ScenarioError && error.code === Code.InvalidArgument && !(session?.answered ?? false))
            throw new FlowError(`прогон ${id} не продолжить: ${this.redact.text(error.message)}`);
          failure = error; // the run fails at the step: below, once it is running again
        }
        services.lifecycle.resume(run.status, position.node, pending, decision);
        this.sink(new RunStarted(id, this.name, true, checkpoint.view?.stages ?? [], this.opts.settings.dryRun));
        if (session === null || opening === null) return this.stopped(id, position.node, failure, services);
        return await this.loop(id, services, session, opening);
      } finally {
        await session?.end();
      }
    });
  }

  /**
   * The work done under the run's lease: a heartbeat keeps it, a lost one aborts the work (the services' signal);
   * released at the end. A run gone or taken over meanwhile ends in `RunLost`, whatever the work threw.
   */
  private async owned(lease: RunLease, work: (services: Execution) => Promise<RunEnd>): Promise<RunEnd> {
    const signal = AbortSignal.any([this.services.signal, lease.signal]);
    try {
      return await work({ ...this.services, signal, lease, lifecycle: new RunLifecycle(lease, this.redact) });
    } finally {
      try {
        lease.assertOwned();
        await this.opts.finalize?.(lease.assertOwned);
      } finally {
        lease.release();
      }
    }
  }

  /**
   * The steps of the session, one after another, until the run stops; the developer's remarks listened to meanwhile
   * (the ones the run keeps from an earlier session wait for musher's first turn). The session ends with it.
   */
  private async loop(
    id: string,
    services: Execution,
    session: RunSession,
    opening: RunResponse | null,
  ): Promise<RunEnd> {
    const talk: Talk = {
      run: id,
      lifecycle: services.lifecycle,
      session,
      turn: false,
      waiting: [...(this.opts.store.getRun(id)?.remarks ?? [])],
      sent: [],
    };
    this.talk = talk;
    const unsubscribe = this.opts.remarks?.((text) => this.remarked(text)) ?? (() => undefined);
    try {
      for (let first = opening; ; first = null) {
        const end = await this.step(talk, services, first);
        if (end !== null) return end;
      }
    } finally {
      unsubscribe();
      this.talk = null;
      await session.end();
    }
  }

  /** A remark of the developer: kept with the run, sent at once on musher's turn, else on its next one. */
  private remarked(text: string): void {
    const talk = this.talk;
    if (talk === null) return;
    text = this.redact.text(text);
    try {
      talk.lifecycle.remark(this.running?.position.node ?? null, text);
    } catch (error) {
      if (error instanceof RunLost) return;
      throw error;
    }
    if (talk.turn) this.sendRemark(talk, text);
    else talk.waiting.push(text);
  }

  /** musher's turn begins (an action came): the remarks that waited for it go up. */
  private ourTurn(talk: Talk): void {
    talk.turn = true;
    for (const text of talk.waiting.splice(0)) this.sendRemark(talk, text);
  }

  private sendRemark(talk: Talk, text: string): void {
    talk.session.remark(text);
    talk.sent.push(text);
  }

  /**
   * The step at the last checkpoint visited until the scenario sends its checkpoint, which is committed (every write
   * guarded: the lease still this drive's) with the remarks it took dropped from the run's. The run's end, or null: on
   * to the next step.
   */
  private async step(talk: Talk, services: Execution, first: RunResponse | null): Promise<RunEnd | null> {
    const { store } = this.opts;
    const id = talk.run;
    const checkpoint = store.lastCheckpoint(id);
    if (checkpoint === undefined) throw new FlowError(`run ${id} has no checkpoint`);
    const position = checkpoint.position;
    if (position === null) return this.done(id, endingOf(store.getRun(id)));
    const node = position.node;
    await this.gate(services.signal).catch(() => undefined); // held: the step waits (an abort: below)
    if (services.signal.aborted) return this.interrupted(id, node, services.lifecycle);
    const started = performance.now();

    let finished: Checkpointed;
    try {
      finished = await this.visit(talk, position, services, first);
      this.redact.assertSafe(finished);
    } catch (failure) {
      return this.stopped(id, node, failure, services);
    }
    const { next, view } = finished;
    const ending: RunEnding | null = finished.ending === null ? null : { result: finished.ending, node };

    const alias = services.lifecycle.completeStep(node, finished, ending, talk.sent);
    talk.sent = [];
    const seconds = (performance.now() - started) / 1000;
    const goto = next?.node ?? END;
    this.sink(new NodeFinished(node, seconds, finished.outcome, goto, view.limits, view.stages, finished.skipped));
    if (alias) this.opts.onAlias?.(id, alias);
    return ending === null ? null : this.done(id, ending);
  }

  /**
   * One visit of the step: the scenario's actions performed until it sends the checkpoint. `node_started` comes before
   * the first action — never for a step the scenario passes by at once. Passed by by the developer (Ctrl+S), its work
   * is aborted and the scenario told to pass it by. Throws what stops the run (a `Pause` too).
   */
  private async visit(
    talk: Talk,
    position: Position,
    services: Execution,
    first: RunResponse | null,
  ): Promise<Checkpointed> {
    const { store } = this.opts;
    const { run: id, session } = talk;
    const node = position.node;
    const skip = new AbortController();
    const own = { ...services, signal: AbortSignal.any([services.signal, skip.signal]) };
    const ctx = new RunContext(own, node, store.getRun(id)?.repo ?? '');
    const visit = new Visit(ctx, {
      list: () => store.getRun(id)?.worktrees ?? [],
      add: (made) => {
        this.redact.assertSafe(made);
        services.lease.write(() => store.addWorktree(id, made));
      },
      held: (workdir) => {
        // every other run that records it: one took it over from another, so any of them may be the live one
        const holders = store
          .listRuns()
          .filter((run) => run.id !== id && run.worktrees.some((w) => w.workdir === workdir))
          .map((run) => {
            const owner = store.owner(run.id);
            return { run: run.id, alive: owner !== null && ownerAlive(owner) };
          });
        return holders.find((h) => h.alive) ?? holders[0] ?? null;
      },
    });
    let begun = false;
    const announce = () => {
      if (!begun) this.sink(new NodeStarted(node, position.label));
      begun = true;
    };
    let actions = 0;
    this.running = { position, skip };
    try {
      for (let down = first ?? (await session.next()); ; down = await session.next()) {
        const kind = down.kind;
        if (kind.case === 'checkpoint') {
          if (begun || !kind.value.skipped) announce();
          if (skip.signal.aborted && !services.signal.aborted)
            this.sink(new Info(node, 'шаг завершился раньше, чем его пропустили', true));
          return checkpointOf(kind.value);
        }
        const doing = kind.case === 'action' ? kind.value.action : undefined;
        if (doing === undefined || doing.case === undefined)
          throw new ScenarioError('scenario run: an action without a case');
        announce();
        if (++actions > MAX_ACTIONS)
          throw new Error(`more than ${MAX_ACTIONS} actions in one visit: the step never finishes`);
        services.signal.throwIfAborted(); // stopped: no more actions
        this.ourTurn(talk);
        if (skip.signal.aborted) return await this.passBy(talk, node); // passed by during the scenario's turn
        let result: Result;
        try {
          result = await visit.perform(doing);
        } catch (failure) {
          if (failure instanceof Pause) throw failure;
          if (!skip.signal.aborted || services.signal.aborted) {
            if (doing.case === 'exec' && failureCategory(failure) === 'unknown')
              throw new NodeFailure(errorMessage(failure), { cause: failure });
            throw failure;
          }
          return await this.passBy(talk, node);
        }
        services.signal.throwIfAborted(); // stopped while it ran: the result is the step's unkept work
        if (skip.signal.aborted) return await this.passBy(talk, node); // passed by while it ran: instead of its result
        talk.turn = false;
        this.redact.assertSafe(result.result?.value);
        session.result(result);
      }
    } finally {
      talk.turn = false;
      this.running = null;
    }
  }

  /** The step passed by by the developer: `skip_now` instead of the action's result, the scenario's skipped checkpoint. */
  private async passBy(talk: Talk, node: string): Promise<Checkpointed> {
    this.running = null;
    talk.turn = false;
    talk.session.skipNow();
    this.sink(new Info(node, 'пропущен разработчиком', true));
    const down = await talk.session.next();
    if (down.kind.case !== 'checkpoint' || !down.kind.value.skipped)
      throw new Error("the scenario didn't pass the step by");
    return checkpointOf(down.kind.value);
  }

  /**
   * What the step's throw makes of the run: waiting on a form (`Pause`), interrupted (the signal), or failed — an
   * action that couldn't be performed, musher's own trouble, a call off the contract: `<node>: <why>`. An agent's
   * failure names its call already (`AgentRunError`: `<label>: <why>`); a call labelled as the step isn't named twice.
   */
  private stopped(run: string, node: string, failure: unknown, services: Execution): RunEnd {
    if (failure instanceof Pause) {
      services.lifecycle.waitForForm(node, failure);
      this.sink(new Waiting(run, node, failure.form));
      return { run, status: 'waiting', node, form: failure.form };
    }
    if (services.signal.aborted) return this.interrupted(run, node, services.lifecycle);
    const error = services.lifecycle.fail(node, failure);
    this.sink(new Failed(run, node, error));
    return { run, status: 'failed', node, error };
  }

  private done(run: string, ending: RunEnding): RunEnd {
    this.sink(new Done(run, ending.result, ending.node));
    return { run, status: 'done', ending };
  }

  private interrupted(run: string, node: string, lifecycle: RunLifecycle): RunEnd {
    lifecycle.interrupt();
    this.sink(new Interrupted(run, node));
    return { run, status: 'interrupted', node };
  }
}

/** How a done run is over; one with none kept (none should be) counts as done. */
function endingOf(run: RunRecord | undefined): RunEnding {
  return run?.ending ?? { result: 'done', node: '' };
}

/** `run-<yyyymmdd-hhmmss>-<4 hex>` (UTC): two processes starting in the same second get different ids. */
export function newRunId(store: Store, now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  for (;;) {
    const id = `run-${stamp}-${randomBytes(2).toString('hex')}`;
    if (store.getRun(id) === undefined) return id;
  }
}

/**
 * Why a run can't go on under the scenario at `config` (the musher.yaml it started with is another), with the command
 * that goes on with it (its mode's), or null.
 */
export function scenarioMismatch(run: RunRecord, config: string): string | null {
  if (run.scenario === null || run.scenario === config) return null;
  return (
    `прогон ${run.id} начат со сценарием ${run.scenario}, а не ${config}: ` +
    `продолжить его — ${resumeCommand(run.id, run.dry_run)} --config ${shellQuote(run.scenario)}`
  );
}
