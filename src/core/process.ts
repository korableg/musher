/**
 * Child processes musher spawns — programs run to their end for what they wrote (`runProcess`), `codex app-server`,
 * talked to over its stdio; the scenario, whose output is read here and whose channel is its socket
 * (`scenario/client.ts`) — and the pids it checks on.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

/** A process by its pipes; `exited` resolves with how it ended: `exit code 3`, `killed by SIGTERM`, `spawn ENOENT`. */
export interface StdioTransport {
  readonly termination?: ProcessTermination;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable | null;
  readonly exited: Promise<string>;
  kill(signal: NodeJS.Signals): void;
}

export interface ProcessTermination {
  code?: number | null;
  signal?: NodeJS.Signals | null;
  spawnError?: string;
}

export function observeProcess(child: ChildProcess, state: ProcessTermination): void {
  child.once('error', (error: NodeJS.ErrnoException) => {
    if (child.pid === undefined) state.spawnError = error.code;
  });
  child.once('exit', (code, signal) => {
    state.code = code;
    state.signal = signal;
  });
}

interface SpawnOptions {
  cwd?: string;
  /** The child's whole environment. */
  env: Readonly<Record<string, string | undefined>>;
}

export function spawnStdio(command: string, args: readonly string[], opts: SpawnOptions): StdioTransport {
  const child = spawn(command, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const termination: ProcessTermination = {};
  observeProcess(child, termination);
  const exited = new Promise<string>((resolve) => {
    child.once('error', (error) => resolve(error.message)); // never started: no `close` follows
    child.once('close', (code, signal) =>
      resolve(signal !== null ? `killed by ${signal}` : `exit code ${code ?? '?'}`),
    );
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    termination,
    exited,
    kill: (signal) => child.kill(signal),
  };
}

/**
 * Each line of `stream`, ended by `\n`, `\r\n` or a lone `\r` (as `node:readline` with `crlfDelay: Infinity`); the
 * last one too when nothing ends it. Unlike `node:readline`, U+2028 and U+2029 don't end a line: JSON leaves them
 * unescaped inside strings, and a JSON line (a Figma text in a command's output) would be cut in two.
 */
export function readLines(stream: Readable, onLine: (line: string) => void): void {
  const decoder = new StringDecoder('utf8');
  const ending = /\r\n|\r|\n/g;
  let pending = ''; // the start of a line that has no end yet
  let afterCr = false; // the last text ended with `\r`: a `\n` opening the next one is its `\r\n`
  const take = (text: string) => {
    if (text === '') return;
    let start = afterCr && text.startsWith('\n') ? 1 : 0;
    ending.lastIndex = start;
    for (let found = ending.exec(text); found !== null; found = ending.exec(text)) {
      onLine(pending + text.slice(start, found.index));
      pending = '';
      start = ending.lastIndex;
    }
    pending += text.slice(start);
    afterCr = text.endsWith('\r');
  };
  stream.on('data', (chunk: Buffer | string) => take(typeof chunk === 'string' ? chunk : decoder.write(chunk)));
  stream.once('end', () => {
    take(decoder.end());
    if (pending !== '') onLine(pending);
    pending = '';
  });
}

export type OutputStream = 'stdout' | 'stderr';

interface RunOptions {
  cwd?: string;
  /** The child's whole environment; none: musher's own. */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * What is kept of the output: `merged` — stdout and stderr in the order they came, as `output`; `split` — `stdout`
   * and `stderr` apart; `ignore` — the child's stdio is ignored: nothing is read, nothing is held open.
   */
  output: 'merged' | 'split' | 'ignore';
  /** Each pipe chunk as it arrives, besides the captured output; never called for `ignore`. */
  onOutput?: (stream: OutputStream, chunk: Buffer) => void;
  /** SIGKILL after this many milliseconds. */
  timeoutMs?: number;
  /** SIGKILL when it aborts. */
  signal?: AbortSignal;
  /** The child leads a process group of its own, and the timeout and the abort kill all of it (`killGroup`). */
  group?: boolean;
}

/** How a program ended and what it wrote; the buffers `RunOptions.output` doesn't ask for are empty. */
interface ProcessResult {
  /** The exit code; null when a signal ended it, or it never started. */
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Why it never started (no such program or directory, a failed spawn), told here and not by a rejection. */
  error: NodeJS.ErrnoException | null;
  timedOut: boolean;
  aborted: boolean;
  output: Buffer;
  stdout: Buffer;
  stderr: Buffer;
}

/** SIGKILL to the child's whole process group (it must be `detached`): what it started dies too; else to the child. */
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/** `command args` run with stdin closed until it ends: how, and what it wrote. */
export function runProcess(command: string, args: readonly string[], opts: RunOptions): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: opts.output === 'ignore' ? 'ignore' : ['ignore', 'pipe', 'pipe'],
      detached: opts.group,
    });
    const merged = opts.output === 'merged';
    const output: Buffer[] = [];
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => {
      (merged ? output : stdout).push(chunk);
      opts.onOutput?.('stdout', chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      (merged ? output : stderr).push(chunk);
      opts.onOutput?.('stderr', chunk);
    });
    let timedOut = false;
    let aborted = false;
    const kill = () => {
      if (opts.group) killGroup(child);
      else child.kill('SIGKILL');
    };
    const onTimeout = () => {
      timedOut = true;
      kill();
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    const timer = opts.timeoutMs === undefined ? undefined : setTimeout(onTimeout, opts.timeoutMs);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const settle = (code: number | null, signal: NodeJS.Signals | null, error: NodeJS.ErrnoException | null) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({
        code,
        signal,
        error,
        timedOut,
        aborted,
        output: Buffer.concat(output),
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      });
    };
    child.on('error', (error) => settle(null, null, error));
    child.on('close', (code, signal) => settle(code, signal, null));
  });
}

/** The last `keep` items pushed: a bounded buffer for the end of a stream, never the whole of it. */
class Recent<T> {
  private readonly kept: T[] = [];

  constructor(private readonly keep: number) {}

  push(item: T): void {
    this.kept.push(item);
    if (this.kept.length > this.keep) this.kept.shift();
  }

  /** The kept items, the oldest first. */
  items(): T[] {
    return [...this.kept];
  }
}

/** The last lines a process wrote to stderr, blanks too: what its failure is explained with. */
export class StderrTail extends Recent<string> {
  constructor(keep = 40) {
    super(keep);
  }

  /** `: <the end of what it wrote>`, or "" when it wrote nothing. */
  tail(): string {
    const text = this.items().join('\n').trim();
    return text ? `: ${text.slice(-2000)}` : '';
  }
}

/** Whether `exited` settles within `ms`. */
export async function exitsWithin(exited: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  const ended = await Promise.race([exited.then(() => true), late]);
  clearTimeout(timer);
  return ended;
}

/** Whether a process with this pid is there (one we may not signal counts as there). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
