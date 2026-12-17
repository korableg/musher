/**
 * The log and the forms without a terminal UI (stdout or stdin not a TTY, `musher … < answers`): the journal's lines
 * on stdout, the form's prompts answered by lines of stdin — one reader for the whole invocation (`resume`'s choice of
 * a run reads it too). The end of input leaves the form unanswered: the run stays waiting. A reader gone from stdout
 * (`musher run … | head`, EPIPE) stops the run quietly (interrupted, resumable). The Ink view is the same journal and
 * the same form dialog with a live bottom area.
 */

import { createInterface, type Interface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { FlowEvent } from '../core/events.ts';
import { aborted } from '../core/queue.ts';
import type { Answer, FormRequest } from '../flow/form.ts';
import { paint } from './ansi.ts';
import type { Desk } from './compose.ts';
import { editText, textEditor, type TextEditor } from './editor.ts';
import { answerForm, type FormIO } from './form.ts';
import { Journal } from './journal.ts';
import type { View, ViewOptions } from './session.ts';
import { DEFAULT_COLUMNS } from './text.ts';

export class PlainView implements View {
  readonly columns: number;
  private readonly journal: Journal;
  private readonly reader: Interface;
  private readonly lines: AsyncIterator<string>;
  private readonly controller = new AbortController();
  private gone = false; // stdout's reader went away (EPIPE): nothing more is written
  private readonly texts: TextEditor; // edits a form's text
  private readonly onError = (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
    this.gone = true;
    this.interrupt();
  };

  constructor(
    opts: ViewOptions & { columns?: number } = {},
    input: Readable = process.stdin,
    private readonly out: Writable = process.stdout,
  ) {
    this.columns = opts.columns ?? DEFAULT_COLUMNS;
    this.texts = textEditor(opts.editor ?? null);
    this.journal = new Journal({ verbose: opts.verbose, columns: () => this.columns });
    this.reader = createInterface({ input, crlfDelay: Infinity });
    this.lines = this.reader[Symbol.asyncIterator]();
    out.on('error', this.onError);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  interrupt(): void {
    this.controller.abort();
  }

  event(e: FlowEvent): void {
    this.print(this.journal.event(e));
  }

  /** The form answered from stdin; null at its end, or once the run is stopped (Ctrl-C, EPIPE) — it stays waiting. */
  async ask(form: FormRequest): Promise<Answer | null> {
    const answered = answerForm(form, this.io()).catch((error: unknown) => {
      if (error instanceof EndOfInput) return null;
      throw error;
    });
    return Promise.race([answered, aborted(this.signal)]);
  }

  refused(_form: FormRequest, error: string): void {
    this.print([paint(error, 'yellow')]);
  }

  print(lines: readonly string[]): void {
    for (const line of lines) this.write(`${line}\n`);
  }

  live(): void {}

  /** Attachments' tokens in the log and the answers shown masked (no keys here: a file is named by its path). */
  attachments(desk: Desk): void {
    this.journal.find = (id) => desk.attachment(id);
  }

  /** A dry run's engine: its line first in the log. */
  showDryRun(): void {
    this.print([this.journal.dryRunLine()]);
  }

  /** stdin let go (a read still waiting would keep the process up); the error listener stays for a late EPIPE. */
  async close(): Promise<void> {
    this.reader.close();
  }

  /** A line of stdin under `prompt`; null at the end of input. */
  async line(prompt: string): Promise<string | null> {
    try {
      return await this.read(prompt);
    } catch (error) {
      if (error instanceof EndOfInput) return null;
      throw error;
    }
  }

  /** A line of stdin under `prompt` (`initial` for an empty one); the end of input throws `EndOfInput`. */
  private async read(prompt: string, initial = ''): Promise<string> {
    this.write(`${prompt}${prompt.endsWith(' ') ? '' : ': '}`);
    const next = await this.lines.next();
    this.write('\n');
    if (next.done) throw new EndOfInput();
    return next.value || initial;
  }

  private write(text: string): void {
    if (!this.gone) this.out.write(text);
  }

  private io(): FormIO {
    return {
      columns: this.columns,
      print: (lines) => this.print(lines.map((line) => this.journal.mask(line))),
      line: (prompt, initial) => this.read(prompt, initial),
      multiline: async (label) => {
        // until a line with a single `.`, or the end of input after some text (with none: `EndOfInput`)
        this.write(`${label} (строка «.» — конец)\n`);
        const text: string[] = [];
        for (;;) {
          const next = await this.lines.next();
          if (next.done && !text.length) throw new EndOfInput();
          if (next.done || next.value === '.') return text.join('\n');
          text.push(next.value);
        }
      },
      confirm: async (prompt, initial) => yes(await this.read(`${prompt} ${initial ? '[Y/n]' : '[y/N]'}`), initial),
      edit: (text) => editText(text, this.texts, { waiting: (line) => this.print([paint(line, 'dim')]) }),
    };
  }
}

class EndOfInput extends Error {
  override name = 'EndOfInput';
}

export function yes(answer: string, initial: boolean): boolean {
  const a = answer.trim().toLowerCase();
  if (!a) return initial;
  return ['y', 'yes', 'д', 'да'].includes(a);
}
