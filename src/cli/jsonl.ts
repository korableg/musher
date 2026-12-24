/**
 * `--jsonl`: for programs, not people. Every event is a JSON line on stdout (`JSON.stringify` of the event: its
 * `kind`, snake_case fields and the engine's stamp, `run` and `seq`); a form's answer is read as one JSON line from
 * stdin (an `Answer`: `{"choice":…,"comment":…,"answers":[{"option":0},{"text":"…"}],"values":{…}}` — an answer per
 * question in order, a value per field by its type, untouched fields left out); a line that isn't one (not JSON,
 * `null`, `42`, an array, a field of the wrong type) or an answer that doesn't fit the form gets
 * `{"kind":"answer_refused","error":…}` and the next line is read. End of input: the run stays waiting. Human hints go
 * to stderr. A reader gone from stdout (EPIPE) stops the run quietly (interrupted, resumable).
 */

import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import { errorMessage } from '../core/errors.ts';
import type { FlowEvent } from '../core/events.ts';
import { readLines } from '../core/process.ts';
import { aborted, EventQueue } from '../core/queue.ts';
import { Answer, type FormRequest } from '../flow/form.ts';
import type { View } from './session.ts';

export class JsonlView implements View {
  readonly columns = 80;
  private readonly queue = new EventQueue<string>();
  private readonly lines = this.queue[Symbol.asyncIterator]();
  private readonly controller = new AbortController();
  private gone = false; // stdout's reader went away (EPIPE)
  private readonly onError = (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
    this.gone = true;
    this.interrupt();
  };

  constructor(
    private readonly input: Readable = process.stdin,
    private readonly out: Writable = process.stdout,
    private readonly err: Writable = process.stderr,
  ) {
    // not `node:readline`: it would cut an answer in two at a U+2028 or U+2029 inside its strings
    readLines(input, (line) => this.queue.push(line));
    input.once('end', () => this.queue.close());
    out.on('error', this.onError);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** SIGINT: the run stops, resumable. */
  interrupt(): void {
    this.controller.abort();
  }

  event(e: FlowEvent): void {
    this.write(e);
  }

  /** The next line that is an answer; null at the end of input or once the run is stopped (SIGINT, EPIPE). */
  ask(_form: FormRequest): Promise<Answer | null> {
    return Promise.race([this.answer(), aborted(this.signal)]);
  }

  private async answer(): Promise<Answer | null> {
    while (!this.signal.aborted) {
      const next = await this.lines.next();
      if (next.done) return null;
      const line = next.value.trim();
      if (!line) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch (error) {
        this.write({
          kind: 'answer_refused',
          error: `not JSON: ${errorMessage(error)}`,
        });
        continue;
      }
      const answer = Answer.safeParse(value);
      if (answer.success) return answer.data;
      this.write({ kind: 'answer_refused', error: `not an answer: ${z.prettifyError(answer.error)}` });
    }
    return null;
  }

  refused(_form: FormRequest, error: string): void {
    this.write({ kind: 'answer_refused', error });
  }

  print(lines: readonly string[]): void {
    for (const line of lines) this.err.write(`${Bun.stripANSI(line)}\n`);
  }

  live(): void {}

  /** stdin let go; the error listener stays for a late EPIPE. */
  async close(): Promise<void> {
    this.queue.close();
    this.input.pause();
  }

  private write(value: unknown): void {
    if (!this.gone) this.out.write(`${JSON.stringify(value)}\n`);
  }
}
