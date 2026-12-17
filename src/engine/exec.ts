/** A program run by musher itself on the host: an argument list, no shell, stdout and stderr together. */

import { existsSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { runProcess, type OutputStream } from '../core/process.ts';
import { NodeFailure, type CommandResult } from '../flow/node.ts';

const OUTPUT_TAIL = 2000; // of what a command that didn't finish wrote: its failure's message ends with it

interface HostExec {
  cwd: string;
  env: Readonly<Record<string, string>>;
  timeout: number; // seconds
  signal?: AbortSignal;
  redact?: (text: string) => string;
  /** Complete, ANSI-free lines as they arrive; an unterminated last line is flushed on exit. */
  onOutput?: (stream: OutputStream, text: string) => void;
}

/**
 * A command that ran and exited: its code and output, whatever the code. One that couldn't run (no such program or
 * directory, a failed spawn) or didn't finish (killed by the timeout, or by a signal of someone else's) throws a
 * `NodeFailure`, the end of what it wrote in its message. Aborted by `signal`: the signal's reason — the node is being
 * stopped. The command runs in a process group of its own, which a timeout or an abort kills whole.
 */
export async function execHost(argv: readonly string[], opts: HostExec): Promise<CommandResult> {
  const [program, ...args] = argv;
  const failed = (why: string, output = '') =>
    new NodeFailure(`${why}${output ? `: ${(opts.redact?.(output) ?? output).slice(-OUTPUT_TAIL)}` : ''}`);
  if (program === undefined) throw failed('empty command');
  if (!existsSync(opts.cwd)) throw failed(`${program}: no directory ${opts.cwd}`);
  const lines = {
    stdout: new OutputLines((text) => opts.onOutput?.('stdout', text)),
    stderr: new OutputLines((text) => opts.onOutput?.('stderr', text)),
  };
  const done = await runProcess(program, args, {
    cwd: opts.cwd,
    env: opts.env,
    output: 'merged',
    timeoutMs: opts.timeout * 1000,
    signal: opts.signal,
    group: true,
    onOutput: opts.onOutput ? (stream, chunk) => lines[stream].write(chunk) : undefined,
  });
  lines.stdout.end();
  lines.stderr.end();
  if (done.error)
    throw failed(done.error.code === 'ENOENT' ? `${program}: not found` : `${program}: ${done.error.message}`);
  if (done.aborted) throw opts.signal?.reason ?? new Error('aborted');
  const output = Bun.stripANSI(done.output.toString()).trim();
  if (done.timedOut) throw failed(`${program}: timed out after ${opts.timeout}s`, output);
  if (done.code === null) throw failed(`${program}: killed by ${done.signal ?? 'a signal'}`, output);
  return { output, exit_code: done.code };
}

/** Pipe boundaries can split UTF-8, ANSI escapes, and secrets: deliver whole lines to the event redactor. */
class OutputLines {
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';

  constructor(private readonly emit: (text: string) => void) {}

  write(chunk: Buffer): void {
    this.pending += this.decoder.write(chunk);
    let end: number;
    while ((end = this.pending.indexOf('\n')) !== -1) {
      this.emit(Bun.stripANSI(this.pending.slice(0, end).replace(/\r$/, '')));
      this.pending = this.pending.slice(end + 1);
    }
  }

  end(): void {
    this.pending += this.decoder.end();
    if (this.pending) this.emit(Bun.stripANSI(this.pending));
    this.pending = '';
  }
}
