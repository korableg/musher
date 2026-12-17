/**
 * One session of a run with the scenario: the `Run` stream of one `musher run` or `musher resume`. `Open` goes up
 * first. The scenario sends exactly one runtime, then the turns alternate. Its turn (after runtime, a result, a skip,
 * or a checkpoint with `next`) ends
 * with its RunResponse — `next()` waits for it, and past the session's timeout stops the process (the run fails at the node,
 * resumable); musher's turn (an action pending) ends with `result` or `skipNow`, and `remark`s may go up meanwhile.
 *
 * `end()` closes musher's side (half-close): the scenario ends its response, RunResponses after that are dropped; past
 * `DRAIN_MS` the call is cancelled. Whatever fails after `end()` is nobody's concern: the session is over.
 */

import { EventQueue } from '../core/queue.ts';
import { runtimeEnvironment, type RuntimeEnvironment } from '../core/runtime_environment.ts';
import type { OpenInit, RunRequestInit, RunResponse } from './protocol.ts';
import { failure, ScenarioError, type ScenarioPeer } from './session.ts';
import { checkpointProblem, type Result } from './visit.ts';

/** How long `end()` waits for the scenario's response to end before it cancels the call. */
const DRAIN_MS = 1000;

export class RunSession {
  private readonly outbox = new EventQueue<RunRequestInit>();
  private readonly cancel = new AbortController();
  private readonly downs: AsyncIterator<RunResponse>;
  private over = false;
  private first = false;
  private ending: Promise<void> | null = null;
  private prepared: Promise<RuntimeEnvironment> | null = null;

  constructor(
    private readonly peer: ScenarioPeer,
    open: OpenInit,
    private readonly timeoutMs: number,
    private readonly onRuntime?: (env: RuntimeEnvironment) => void,
  ) {
    this.outbox.push({ kind: { case: 'open', value: open } });
    this.downs = peer.run(this.outbox, this.cancel.signal)[Symbol.asyncIterator]();
  }

  /** An action/checkpoint was received; runtime alone does not accept a resume. */
  get answered(): boolean {
    return this.first;
  }

  /** The environment of this stream, shared by startup and every launch; unavailable once the session ends. */
  async runtimeEnvironment(): Promise<RuntimeEnvironment> {
    this.assertActive();
    if (!this.peer.alive) throw new ScenarioError('scenario runtime session is closed');
    this.prepared ??= this.bootstrap();
    const env = await this.prepared;
    this.assertActive();
    if (!this.peer.alive) throw new ScenarioError('scenario runtime session is closed');
    return env;
  }

  async next(): Promise<RunResponse> {
    this.assertActive();
    this.prepared ??= this.bootstrap();
    await this.prepared;
    this.assertActive();
    const down = await this.read();
    if (down.kind.case === 'runtime') throw new ScenarioError('scenario run: runtime must be the first response only');
    this.first = true;
    return down;
  }

  private assertActive(): void {
    if (this.over) throw new ScenarioError('scenario run: the session is over');
  }

  private async bootstrap(): Promise<RuntimeEnvironment> {
    const first = await this.read();
    if (first.kind.case !== 'runtime') throw new ScenarioError('scenario run: expected runtime as the first response');
    const env = runtimeEnvironment(first.kind.value.env, first.kind.value.secret);
    this.assertActive();
    this.onRuntime?.(env);
    return env;
  }

  private async read(): Promise<RunResponse> {
    this.assertActive();
    const seconds = Math.round(this.timeoutMs / 1000);
    const timer = setTimeout(
      () => this.peer.stop(`run: no answer in ${seconds}s — the scenario is stopped`),
      this.timeoutMs,
    );
    let got: IteratorResult<RunResponse>;
    try {
      got = await this.downs.next();
    } catch (error) {
      throw failure('run', error);
    } finally {
      clearTimeout(timer);
    }
    if (got.done) throw new ScenarioError('scenario run: the session ended without an answer');
    const down = got.value;
    const kind = down.kind;
    if (kind.case === undefined)
      throw new ScenarioError('scenario run: a down message without an action, checkpoint or runtime');
    if (kind.case === 'action' && kind.value.action.case === undefined)
      throw new ScenarioError('scenario run: an action without a case');
    const problem = kind.case === 'checkpoint' ? checkpointProblem(kind.value) : null;
    if (problem !== null) throw new ScenarioError(`scenario run: ${problem}`);
    return down;
  }

  /** The pending action's result: the scenario's turn again. */
  result(result: Result): void {
    this.send({ kind: { case: 'result', value: result } });
  }

  /** Instead of the pending action's result: the developer passes the step by (Ctrl+S). */
  skipNow(): void {
    this.send({ kind: { case: 'skipNow', value: {} } });
  }

  /** The developer's remark, on musher's turn: no answer. */
  remark(text: string): void {
    this.send({ kind: { case: 'remark', value: { text } } });
  }

  /** musher's side closed; the response drained for at most `DRAIN_MS`, then the call cancelled. Idempotent. */
  end(): Promise<void> {
    this.ending ??= this.close();
    return this.ending;
  }

  private send(up: RunRequestInit): void {
    if (this.over) throw new ScenarioError('scenario run: the session is over');
    this.outbox.push(up);
  }

  private async close(): Promise<void> {
    this.over = true;
    this.prepared = null;
    this.outbox.close();
    const drained = (async () => {
      try {
        while (!(await this.downs.next()).done);
      } catch {
        // ended with an error: over all the same
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, DRAIN_MS)));
    await Promise.race([drained, late]);
    clearTimeout(timer);
    this.cancel.abort();
  }
}
