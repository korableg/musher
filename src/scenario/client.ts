/**
 * The scenario's process and the gRPC channel to it (`proto/musher/scenario/v1/scenario.proto`): the process spawned with
 * MUSHER_SCENARIO_SOCKET and the run's settings in MUSHER_SCENARIO_CONFIG_DIR, _STATE_DIR, _DRY_RUN and _PARAMS, its
 * stdout and stderr appended to the agents' log as `[scenario] <line>`, the socket waited for, the calls made on it
 * over HTTP/2 (Connect's gRPC transport). The socket is musher's: removed before the start and whenever the process
 * ends. `describe` is a unary call with a deadline; `run` is the session's bidirectional stream, with none — the
 * session times the scenario's turns itself and stops the process (`stop`) when one takes too long. When the process
 * goes — it exited or was stopped — the pending calls and streams fail with `ScenarioClosed`: how it ended and the
 * tail of its output (a stream cut by the process's death is told by the child's exit).
 *
 * The client knows nothing of musher.yaml: the argv, cwd, environment, socket path and log come as arguments.
 */

import { mkdirSync, rmSync } from 'node:fs';
import { connect as dial } from 'node:net';
import { dirname } from 'node:path';
import type { Duplex } from 'node:stream';
import { Code, ConnectError, createClient, type Client } from '@connectrpc/connect';
import { createGrpcTransport, Http2SessionManager } from '@connectrpc/connect-node';
import { ProcessLog, type LogScope } from '../core/process_log.ts';
import { exitsWithin, readLines, spawnStdio, StderrTail, type StdioTransport } from '../core/process.ts';
import {
  ERROR_DOMAIN,
  ErrorInfoSchema,
  ScenarioService,
  type DescribeResponse,
  type Method,
  type RunRequestInit,
  type RunResponse,
  type ScenarioSettings,
} from './protocol.ts';

/** The env vars with the socket's path and the run's settings. */
const SOCKET_ENV = 'MUSHER_SCENARIO_SOCKET';
const CONFIG_DIR_ENV = 'MUSHER_SCENARIO_CONFIG_DIR';
const STATE_DIR_ENV = 'MUSHER_SCENARIO_STATE_DIR';
const DRY_RUN_ENV = 'MUSHER_SCENARIO_DRY_RUN';
const PARAMS_ENV = 'MUSHER_SCENARIO_PARAMS';

/** sun_path holds 104 bytes on macOS (108 on Linux), the terminating NUL among them. */
export const MAX_SOCKET_PATH = 103;

export class ScenarioSocketPathTooLong extends Error {
  override name = 'ScenarioSocketPathTooLong';
}

/** The process as the client needs it: its output, its end, a signal. */
export type ScenarioProcess = Pick<StdioTransport, 'stdout' | 'stderr' | 'exited' | 'kill'>;

/** Where the scenario serves: a connection to it, whether it takes one yet, the file to remove. */
export interface ScenarioSocket {
  readonly path: string;
  connect(): Duplex;
  accepts(): Promise<boolean>;
  remove(): void;
}

function unixSocket(path: string): ScenarioSocket {
  return {
    path,
    connect: () => dial(path),
    accepts: () =>
      new Promise((resolve) => {
        const probe = dial(path);
        probe.once('connect', () => {
          probe.destroy();
          resolve(true);
        });
        probe.once('error', () => resolve(false));
      }),
    remove: () => rmSync(path, { force: true }),
  };
}

interface ScenarioSpawn {
  argv: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string | undefined>>; // the whole environment
  socketPath: string;
  /** The run's settings, given to the process as env vars (over `env`). */
  settings: ScenarioSettings;
  logPath?: string | null; // its stdout and stderr, as `[scenario] <line>`
  logScope?: () => LogScope;
  redact?: (text: string) => string;
}

/** The scenario answered a call with an error status: its code, the ErrorInfo's reason and metadata if it sent one. */
export class ScenarioRpcError extends Error {
  override name = 'ScenarioRpcError';
  constructor(
    readonly method: Method,
    readonly code: Code,
    readonly reason: string,
    readonly metadata: Readonly<Record<string, string>>,
    detail: string,
  ) {
    super(detail);
  }
}

/** The process went (or was stopped) before the answer came. */
export class ScenarioClosed extends Error {
  override name = 'ScenarioClosed';
}

interface Pending {
  reject: (error: ScenarioClosed) => void;
  abort: AbortController;
}

const GRACE_MS = 8000;
/** How often the socket is tried while the process starts. */
const POLL_MS = 25;
/** How long a call's transport error waits for the process's end, to be told as that end. */
const SETTLE_MS = 500;

export class ScenarioClient {
  /** Settles (never rejects) once the process is gone, with why. */
  readonly closed: Promise<ScenarioClosed>;
  private readonly output = new StderrTail();
  private readonly sessions: Http2SessionManager;
  private readonly client: Client<typeof ScenarioService>;
  private readonly pending = new Set<Pending>();
  private failure: ScenarioClosed | null = null;
  private stopping = false;

  constructor(
    private readonly child: ScenarioProcess,
    private readonly socket: ScenarioSocket,
    opts: { onOutput?: (line: string) => void; redact?: (text: string) => string } = {},
  ) {
    for (const stream of [child.stdout, child.stderr]) {
      if (stream === null) continue;
      readLines(stream, (line) => {
        const clean = opts.redact?.(line) ?? line;
        opts.onOutput?.(clean);
        this.output.push(clean);
      });
    }
    this.sessions = new Http2SessionManager('http://localhost', undefined, {
      createConnection: () => socket.connect(),
    });
    const transport = createGrpcTransport({ baseUrl: 'http://localhost', sessionManager: this.sessions });
    this.client = createClient(ScenarioService, transport);
    this.closed = child.exited.then((how) => {
      const why = this.stopping ? 'scenario closed' : `scenario exited (${how})${this.output.tail()}`;
      this.fail(new ScenarioClosed(why));
      this.socket.remove(); // gone with the process, however it ended
      return this.failure ?? new ScenarioClosed('scenario closed');
    });
  }

  /**
   * The process of `opts.argv` serving on `opts.socketPath`, its output appended to
   * `opts.logPath`.
   */
  static spawn(opts: ScenarioSpawn): ScenarioClient {
    const [command, ...args] = opts.argv;
    if (command === undefined) throw new Error('scenario: an empty command');
    if (Buffer.byteLength(opts.socketPath) > MAX_SOCKET_PATH) {
      throw new ScenarioSocketPathTooLong(
        `scenario: the socket path ${opts.socketPath} is longer than ${MAX_SOCKET_PATH} bytes — a shorter MUSHER_STATE_DIR`,
      );
    }
    const socket = unixSocket(opts.socketPath);
    mkdirSync(dirname(socket.path), { recursive: true, mode: 0o700 });
    socket.remove();
    const env = {
      ...opts.env,
      [SOCKET_ENV]: socket.path,
      [CONFIG_DIR_ENV]: opts.settings.config_dir,
      [STATE_DIR_ENV]: opts.settings.state_dir,
      [DRY_RUN_ENV]: String(opts.settings.dry_run),
      [PARAMS_ENV]: JSON.stringify(opts.settings.params),
    };
    const child = spawnStdio(command, args, { cwd: opts.cwd, env });
    child.stdin.on('error', () => undefined); // a process that never started: `exited` tells why
    child.stdin.end();
    const log = new ProcessLog(opts.logPath ?? null, 'scenario', 'scenario', opts.logScope, opts.redact);
    log.write('scenario process started');
    log.phase = 'work';
    const client = new ScenarioClient(child, socket, { onOutput: (line) => log.write(line), redact: opts.redact });
    void child.exited.then(() => log.finish(client.stopping ? 'cancelled' : 'failed'));
    return client;
  }

  /** False once the process is gone (or going): a new call fails at once. */
  get alive(): boolean {
    return this.failure === null;
  }

  /** Resolves once the socket takes a connection; the process gone first, or `timeoutMs` over, fails with why. */
  async open(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.failure !== null) throw this.failure;
      if (await this.socket.accepts()) return;
      if (this.failure !== null) throw this.failure;
      if (Date.now() >= deadline) {
        this.stop(`no socket at ${this.socket.path} in ${Math.round(timeoutMs / 1000)}s — the scenario is stopped`);
        throw this.failure;
      }
      await Promise.race([Bun.sleep(POLL_MS), this.closed]);
    }
  }

  /** The scenario's description; past `timeoutMs` the process is stopped. */
  async describe(timeoutMs: number): Promise<DescribeResponse> {
    if (this.failure !== null) throw this.failure;
    const { pending, gone } = this.pend();
    const answer = this.client.describe({}, { timeoutMs, signal: pending.abort.signal });
    answer.catch(() => undefined); // lost the race to the process's end: `gone` tells
    try {
      return await Promise.race([answer, gone]);
    } catch (error) {
      throw await this.failed('describe', error, timeoutMs);
    } finally {
      this.pending.delete(pending);
    }
  }

  /**
   * A session: `requests` go up as they come, the scenario's RunResponses come back. No deadline: the caller times the
   * scenario's turns (`stop`). It ends when the scenario ends its response; `signal` cancels it (the error is then
   * Connect's own, as it came). The process gone first ends it with `ScenarioClosed`.
   */
  run(requests: AsyncIterable<RunRequestInit>, signal: AbortSignal): AsyncIterable<RunResponse> {
    return { [Symbol.asyncIterator]: () => this.stream(requests, signal) };
  }

  /**
   * Ends the process: the channel closed, SIGTERM, SIGKILL if it is still there `grace` ms later; then the socket
   * file removed.
   */
  async close(grace = GRACE_MS): Promise<void> {
    this.stopping = true;
    this.fail(new ScenarioClosed('scenario closed'));
    await this.kill(grace);
    this.socket.remove();
  }

  private async *stream(
    requests: AsyncIterable<RunRequestInit>,
    signal: AbortSignal,
  ): AsyncGenerator<RunResponse, void, undefined> {
    if (this.failure !== null) throw this.failure;
    const { pending, gone } = this.pend();
    try {
      const downs = this.client.run(requests, { signal: AbortSignal.any([signal, pending.abort.signal]) });
      const it = downs[Symbol.asyncIterator]();
      for (;;) {
        const next = it.next();
        next.catch(() => undefined); // lost the race to the process's end: `gone` tells
        const got = await Promise.race([next, gone]);
        if (got.done) return;
        yield got.value;
      }
    } catch (error) {
      if (signal.aborted && !(error instanceof ScenarioClosed)) throw error; // cancelled by the caller
      throw await this.failed('run', error, 0);
    } finally {
      this.pending.delete(pending);
    }
  }

  /** A call or a stream in flight: failed when the process goes. */
  private pend(): { pending: Pending; gone: Promise<never> } {
    const pending: Pending = { reject: () => undefined, abort: new AbortController() };
    const gone = new Promise<never>((_, reject) => (pending.reject = reject));
    gone.catch(() => undefined); // a stream may be over before the process goes
    this.pending.add(pending);
    return { pending, gone };
  }

  /** A failed call as musher tells it: the process's end, a deadline missed, or the scenario's error status. */
  private async failed(method: Method, error: unknown, timeoutMs: number): Promise<Error> {
    if (error instanceof ScenarioClosed) return error;
    const e = ConnectError.from(error);
    if (e.code === Code.DeadlineExceeded) {
      this.stop(`${method}: no answer in ${Math.round(timeoutMs / 1000)}s — the scenario is stopped`);
      return this.failure ?? e;
    }
    const info = e.findDetails(ErrorInfoSchema).find((d) => d.domain === ERROR_DOMAIN);
    if (info !== undefined) return new ScenarioRpcError(method, e.code, info.reason, info.metadata, e.rawMessage);
    if (TRANSPORT.has(e.code) && (this.failure !== null || (await exitsWithin(this.child.exited, SETTLE_MS)))) {
      await this.closed;
      return this.failure ?? e;
    }
    return new ScenarioRpcError(method, e.code, '', {}, e.rawMessage);
  }

  /**
   * The conversation can't go on (a call past its deadline, a session's turn past its time, no socket in time): the
   * process is stopped at once, and what is pending fails with `why`.
   */
  stop(why: string): void {
    if (this.failure !== null) return;
    this.fail(new ScenarioClosed(`${why}${this.output.tail()}`));
    void this.kill(GRACE_MS).then(() => this.socket.remove());
  }

  /** The channel closed; SIGTERM, SIGKILL if it is still there after `grace` ms. */
  private async kill(grace: number): Promise<void> {
    this.sessions.abort();
    this.child.kill('SIGTERM');
    if (await exitsWithin(this.child.exited, grace)) return;
    this.child.kill('SIGKILL');
    await exitsWithin(this.child.exited, grace);
  }

  private fail(error: ScenarioClosed): void {
    if (this.failure === null) this.failure = error;
    for (const pending of this.pending) {
      pending.abort.abort(this.failure);
      pending.reject(this.failure);
    }
    this.pending.clear();
  }
}

/** Codes a broken connection gives: told as the process's end when the process did end. */
const TRANSPORT = new Set([Code.Unavailable, Code.Internal, Code.Unknown, Code.Canceled, Code.Aborted]);
