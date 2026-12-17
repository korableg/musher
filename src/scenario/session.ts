/**
 * The scenario as the engine talks to it: `describe` typed, a run's session opened (`run` → `RunSession`), the
 * scenario's errors told by their reason. The run's settings are no message's: the process gets them when it is
 * spawned (`client.ts`). It talks through a `ScenarioPeer` — the process's `ScenarioClient`, or a test's scenario
 * in-process — and a peer that died (a crash, a turn past its time) is replaced on the next call or session by a new
 * one (`connect`): the run that failed with it resumes on a fresh process.
 */

import type { Code } from '@connectrpc/connect';
import { errorMessage } from '../core/errors.ts';
import { deferred } from '../core/queue.ts';
import type { RuntimeEnvironment } from '../core/runtime_environment.ts';
import { ScenarioRpcError } from './client.ts';
import {
  ErrorReason,
  reasonName,
  type DescribeResponse,
  type Method,
  type OpenInit,
  type RunRequestInit,
  type RunResponse,
} from './protocol.ts';
import { RunSession } from './run_session.ts';

export interface ScenarioBinding {
  run(open: OpenInit): Promise<RunSession>;
  runtimeEnvironment(): Promise<RuntimeEnvironment>;
  release(): void;
}

/** What carries the calls and the sessions. `alive` false: the next call connects anew. */
export interface ScenarioPeer {
  readonly alive: boolean;
  /** Resolves once calls can be made: the process started and serving. */
  open(timeoutMs: number): Promise<void>;
  describe(timeoutMs: number): Promise<DescribeResponse>;
  /** A session's stream: the RunRequests as they come, the RunResponses back; `signal` cancels it. */
  run(requests: AsyncIterable<RunRequestInit>, signal: AbortSignal): AsyncIterable<RunResponse>;
  /** Stops the process at once (a turn past its time): what is pending fails with `why`. */
  stop(why: string): void;
  close(): Promise<void>;
}

/**
 * The scenario can't be talked to: it refused a request (`reason`, `code` — INVALID_ARGUMENT is a request that is
 * wrong), implements no such method, answered off the contract (no reason, no code).
 */
export class ScenarioError extends Error {
  override name = 'ScenarioError';
  constructor(
    message: string,
    readonly reason: string = '',
    readonly code: Code | null = null,
  ) {
    super(message);
  }
}

interface SessionOptions {
  /** A new peer: the first one, and the next one after a peer died. */
  connect: () => ScenarioPeer;
  /** Seconds a scenario's turn in a session (and the process's start) may take; `describe` gets `QUICK_S`. */
  timeout: number;
}

/** Seconds for describe: it only reads. */
const QUICK_S = 30;

/** Reasons that are the node's own failure: the run fails at the node with the scenario's message. */
const NODE_REASONS = new Set([reasonName(ErrorReason.NODE_FAILED), reasonName(ErrorReason.NONDETERMINISTIC_STEP)]);

export class ScenarioSession {
  private peer: ScenarioPeer | null = null;
  private ready: Promise<ScenarioPeer> | null = null;

  constructor(private readonly opts: SessionOptions) {}

  /** The first peer started: a scenario that doesn't start is refused here. */
  async open(): Promise<this> {
    await this.connected();
    return this;
  }

  async describe(): Promise<DescribeResponse> {
    const peer = await this.connected();
    try {
      return await peer.describe(QUICK_S * 1000);
    } catch (error) {
      throw failure('describe', error);
    }
  }

  /**
   * A run's session: `open` goes up first. The process is started if it isn't (a start that fails throws here); the
   * scenario's errors come from the session's `next()`.
   */
  async run(open: OpenInit): Promise<RunSession> {
    const peer = await this.connected();
    return new RunSession(peer, open, this.opts.timeout * 1000);
  }

  async bind(onRuntime?: (env: RuntimeEnvironment) => void): Promise<ScenarioBinding> {
    const peer = await this.connected();
    const started = deferred<RunSession>();
    let active = true;
    let stream: RunSession | null = null;
    const alive = () => {
      if (!active || this.peer !== peer || !peer.alive) throw new ScenarioError('scenario runtime session is closed');
    };
    return {
      run: async (open) => {
        alive();
        if (stream !== null) throw new ScenarioError('scenario run: the stream is already open');
        stream = new RunSession(peer, open, this.opts.timeout * 1000, onRuntime);
        started.resolve(stream);
        return stream;
      },
      runtimeEnvironment: async () => {
        alive();
        const running = await started.promise;
        alive();
        const env = await running.runtimeEnvironment();
        alive();
        return env;
      },
      release: () => {
        active = false;
        stream = null;
        started.reject(new ScenarioError('scenario runtime session is closed'));
      },
    };
  }

  /** The process ended. */
  async close(): Promise<void> {
    const peer = this.peer;
    this.peer = null;
    this.ready = null;
    await peer?.close();
  }

  /** The live peer, started; a dead one replaced. */
  private connected(): Promise<ScenarioPeer> {
    if (this.peer !== null && !this.peer.alive) this.ready = null;
    this.ready ??= this.start().catch((error: unknown) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  private async start(): Promise<ScenarioPeer> {
    const peer = this.opts.connect();
    this.peer = peer;
    try {
      await peer.open(this.opts.timeout * 1000);
    } catch (error) {
      await peer.close();
      throw new Error(`scenario start: ${errorMessage(error)}`, { cause: error });
    }
    return peer;
  }
}

/**
 * A node's failure is the scenario's own message (the run shows it after the node's id); a refusal of the call is a
 * `ScenarioError` with its reason and code; anything else (the process's end) says the method.
 */
export function failure(method: Method, error: unknown): Error {
  if (error instanceof ScenarioRpcError) {
    if (NODE_REASONS.has(error.reason)) return new Error(error.message);
    const reason = error.reason ? ` (${error.reason})` : '';
    return new ScenarioError(`scenario ${method}: ${error.message}${reason}`, error.reason, error.code);
  }
  return new Error(`scenario ${method}: ${errorMessage(error)}`, { cause: error });
}
