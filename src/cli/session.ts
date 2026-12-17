/**
 * One CLI invocation: the engine opened on the settings, a run started or resumed, its events shown by a `View`
 * (the Ink terminal or `--jsonl`), its forms answered through the view, the input line's keys while it works (a
 * `Dispatcher` over the engine's `message`, `skip`, `pause`), the attachments the view's inputs make (the engine's
 * `attach`), and what to say when it stops.
 */

import { spawn } from 'node:child_process';
import type { Settings } from '../config/settings.ts';
import { tokenOf } from '../core/attachments.ts';
import { errorMessage } from '../core/errors.ts';
import type { FlowEvent } from '../core/events.ts';
import { Engine, type OpenOptions } from '../engine/api.ts';
import { resumeCommand, type RunRef } from '../engine/runs.ts';
import { FormError, type Answer, type FormRequest } from '../flow/form.ts';
import { paint } from './ansi.ts';
import { summary } from './commands.ts';
import type { Desk } from './compose.ts';
import { Dispatcher } from './dispatch.ts';

export interface View {
  /** An engine event: the log, the status line. */
  event(e: FlowEvent): void;
  /** A form; null: no answer now (Ctrl-C, end of input) — the run stays waiting. */
  ask(form: FormRequest): Promise<Answer | null>;
  /** The answer didn't fit the form: say why (the form is asked again). */
  refused(form: FormRequest, error: string): void;
  /** Lines for the developer (hints, the summary). */
  print(lines: readonly string[]): void;
  /** One line from the developer (`resume`'s choice of a run), from the input the forms read; null — none (the end). */
  line?(prompt: string): Promise<string | null>;
  /** The input line while agents work (null: none — a form, the end). */
  live(dispatcher: Dispatcher | null): void;
  /** What Ctrl+O does (a view with keys); `ready` — whether the run has a worktree to open yet. */
  editor?(open: () => void, ready: () => boolean): void;
  /** The engine's attachments: the view's inputs attach through it (Ctrl+V, a file dropped), its log shows masks. */
  attachments?(desk: Desk): void;
  /**
   * The invocation's engine is a dry run's: the view says so from its first screen (the status line's `dry-run`, the
   * log's line). Called once, when the invocation opens, before any event — a resume that only shows its form again
   * has no `run_started` — and the only way a view learns the mode; but for `run`'s splash, whose passport takes it
   * from the settings when the scene starts (`Passport.dryRun`: a key can end the scene before this call comes).
   */
  showDryRun?(): void;
  /** Ctrl-C stops the run through this signal. */
  readonly signal: AbortSignal;
  /** Stops the run (SIGINT): aborts `signal`. */
  interrupt?(): void;
  readonly columns: number;
  close(): Promise<void>;
}

/** What a view is opened with besides its streams. */
export interface ViewOptions {
  verbose?: boolean; // agents' messages whole
  editor?: string | null; // musher.yaml `editor`: what a form's text is edited in
}

interface SessionOptions {
  settings: Settings;
  view: View;
  /** The developer can write to the agents (the terminal; not `--jsonl`). */
  interactive?: boolean;
  /** musher.yaml `editor`: what Ctrl+O opens the run's worktree in. */
  editor?: string | null;
  /** Engine options for tests: flows, store, providers. */
  engine?: Partial<OpenOptions>;
  dryRunDelay?: number;
}

/** The process's exit codes. */
export const EXIT_CODE = {
  ok: 0, // done, or waiting for an answer
  failed: 1, // the run failed, or the command refused
  config: 2, // musher.yaml, the scenario or an answer don't hold
  interrupted: 130, // Ctrl-C: resumable
} as const;
type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];

/** How a start/resume ended: the exit code, the run (null: none was started). */
type Exit = { code: ExitCode; run: string | null };

export class CliSession {
  private run: string | null = null;
  private dispatcher: Dispatcher | null = null;

  private constructor(
    readonly engine: Engine,
    private readonly opts: SessionOptions,
  ) {}

  static async open(opts: SessionOptions): Promise<CliSession> {
    const engine = await Engine.open({ settings: opts.settings, dryRunDelay: opts.dryRunDelay, ...opts.engine });
    const session = new CliSession(engine, opts);
    opts.view.editor?.(
      () => session.openEditor(),
      () => session.worktree !== null,
    );
    opts.view.attachments?.(engine);
    if (engine.settings.dryRun) opts.view.showDryRun?.();
    return session;
  }

  /**
   * Ctrl+O: the run's current worktree (the one the agents work in now) in the editor of musher.yaml —
   * `<editor> <dir> [its args]`, in the background. Before the run has one (the plan, the Jira text) there's nothing
   * to open.
   */
  private openEditor(): void {
    const say = (line: string, style: 'dim' | 'yellow') => this.opts.view.print([paint(line, style)]);
    const editor = this.opts.editor;
    if (!editor) return say('редактор не задан: editor в musher.yaml (например `editor: zed`)', 'yellow');
    const dir = this.worktree;
    if (dir === null) return say('рабочей копии ещё нет: Ctrl+O откроет её, когда прогон дойдёт до репо', 'dim');
    const [program = '', ...args] = editor.split(/\s+/).filter(Boolean);
    try {
      const child = spawn(program, [dir, ...args], { detached: true, stdio: 'ignore' });
      child.on('error', (error) => say(`${program}: ${error.message}`, 'yellow'));
      child.unref();
      say(`→ ${program} ${dir}`, 'dim');
    } catch (error) {
      say(`${program}: ${errorMessage(error)}`, 'yellow');
    }
  }

  /** The worktree the run works in now (its last checkpoint's), read when a node is done; null before the first. */
  private worktree: string | null = null;

  private readWorktree(): void {
    this.worktree = (this.run && this.engine.status({ id: this.run })?.workspace?.workdir) || null;
  }

  /** A new run; `attach` — files for the task (absolute paths): their tokens go after its text. */
  start(request: string, repo: string, flow?: string, attach: readonly string[] = []): Promise<Exit> {
    const tokens = attach.map((path) => tokenOf(this.engine.attach({ path }).id));
    const task = [request, ...tokens].filter(Boolean).join(' ');
    return this.follow(this.engine.start({ request: task, repo, flow, signal: this.opts.view.signal }));
  }

  /** Goes on with a run (id or key). */
  resume(which: RunRef): Promise<Exit> {
    return this.follow(this.engine.resume(which, undefined, { signal: this.opts.view.signal }));
  }

  /** The engine closed: its store, and the scenario's process. */
  close(): Promise<void> {
    return this.engine.close();
  }

  /** The run's events shown until it stops; each form it waits on asked, the run going on with the answer. */
  private async follow(first: AsyncIterable<FlowEvent>): Promise<Exit> {
    let stream: AsyncIterable<FlowEvent> | null = first;
    let last: FlowEvent | undefined;
    while (stream !== null) {
      this.live(true);
      try {
        for await (const event of stream) {
          last = event;
          this.event(event);
        }
      } finally {
        this.live(false);
      }
      stream = last?.kind === 'waiting' ? await this.answered(last.run, last.form) : null;
    }
    return await this.end(last);
  }

  /** The form asked until an answer is taken: the run going on with it; null — no answer (the run stays waiting). */
  private async answered(run: string, form: FormRequest): Promise<AsyncIterable<FlowEvent> | null> {
    const { view } = this.opts;
    for (;;) {
      const answer = await view.ask(form);
      if (answer === null) return null;
      try {
        return await this.checked(this.engine.resume({ id: run }, answer, { signal: view.signal }));
      } catch (error) {
        if (!(error instanceof FormError)) throw error;
        view.refused(form, error.message);
      }
    }
  }

  /** The answer checked before the run goes on (a refused one keeps the run waiting on the same form). */
  private async checked(stream: AsyncIterable<FlowEvent>): Promise<AsyncIterable<FlowEvent>> {
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next(); // a refusal is thrown before any event
    return {
      async *[Symbol.asyncIterator]() {
        if (!first.done) yield first.value;
        for (let next = await iterator.next(); !next.done; next = await iterator.next()) yield next.value;
      },
    };
  }

  private event(event: FlowEvent): void {
    if (event.kind === 'run_started') this.run = event.run;
    if (event.kind === 'run_started' || event.kind === 'node_finished') this.readWorktree(); // a checkpoint is written
    this.dispatcher?.event(event);
    this.opts.view.event(event);
  }

  private live(on: boolean): void {
    if (!this.opts.interactive) return;
    const supervisor = this.opts.settings.config.supervisor !== null;
    this.dispatcher ??= new Dispatcher(this.engine, (line) => this.opts.view.print([line]), supervisor);
    this.opts.view.live(on ? this.dispatcher : null);
  }

  /**
   * What to say when the run stops, and the exit code. The command that goes on with it (`resumeCommand`) carries
   * `--dry-run` for a dry run: the engine's mode is the run's (a resume in the other one is refused). A failure reads
   * as a headline: its error's first line bold red (`✗ Ошибка: …`), the other lines under it, indented.
   */
  private async end(last: FlowEvent | undefined): Promise<Exit> {
    const { view } = this.opts;
    const run = this.run ?? (last && 'run' in last ? last.run : null);
    const resume = resumeCommand(run ? this.handle(run) : '', this.engine.settings.dryRun);
    const detail = run && last?.kind === 'done' ? await this.engine.detail({ id: run }) : undefined;
    switch (last?.kind) {
      case 'done':
        if (detail) view.print(summary(detail, view.columns));
        return { code: EXIT_CODE.ok, run };
      case 'waiting':
        view.print([paint(`Ждёт ответа: ${resume}`, 'yellow')]);
        return { code: EXIT_CODE.ok, run };
      case 'interrupted':
        view.print([`${paint('Прервано.', 'yellow')} Продолжить: ${paint(resume, 'bold')}`]);
        return { code: EXIT_CODE.interrupted, run };
      case 'failed': {
        const [headline = '', ...rest] = last.error.trimEnd().split('\n');
        view.print([
          paint(`✗ Ошибка: ${headline}`, 'bold', 'red'),
          ...rest.map((line) => `  ${line}`),
          `Повторить с упавшего шага: ${paint(resume, 'bold')}`,
        ]);
        return { code: EXIT_CODE.failed, run };
      }
      default:
        return { code: EXIT_CODE.failed, run };
    }
  }

  /** What `musher resume` takes for this run: its key while it leads here, else the run's id. */
  handle(run: string): string {
    const key = this.engine.status({ id: run })?.key;
    return key && this.engine.resolve(key) === run ? key : run;
  }
}
