/** `NodeContext` as the executor gives it to one run of one node. */

import { basename, join } from 'node:path';
import { AgentPrompt, CommandFinished, CommandOutput, CommandStarted, Info, type EventSink } from '../core/events.ts';
import { textOf } from '../core/json.ts';
import { ProcessLog } from '../core/process_log.ts';
import { shellJoin } from '../core/shell.ts';
import { decide, request, type Decision, type Form, type Level } from '../flow/form.ts';
import {
  NodeFailure,
  Pause,
  type AgentCall,
  type AgentReply,
  type CommandResult,
  type Effect,
  type ExecOptions,
  type NodeContext,
} from '../flow/node.ts';
import { revision } from '../git/revision.ts';
import { scripted } from '../provider/dry_run.ts';
import type { AgentRunner } from '../provider/runner.ts';
import { execHost } from './exec.ts';
import type { RunLease } from './lease.ts';
import { RunProgress } from './progress.ts';
import { Redactor } from './redact.ts';
import { clip, clippedAnswer, OUTPUT_TAIL, PROMPT_MAX, TEXT_MAX } from './run_journal.ts';
import type { JournalBody } from './store.ts';

/** What every node of a session shares. */
export interface Services {
  redactor?: Redactor;
  log?: { path: string; redact: (text: string) => string };
  lease: RunLease;
  runner: AgentRunner;
  sink: EventSink;
  stateDir: string;
  dryRun: boolean;
  baseRef: string | null;
  signal: AbortSignal;
  /** `commands:` of musher.dry-run.yaml: node id → {stdout, exit_code}, or a list of them (one per call). */
  commands: Readonly<Record<string, unknown>>;
  /** Dry-run command calls per node, for the process: a list of canned answers goes on across its calls. */
  commandCalls: Map<string, number>;
  /** Resolves at once, or, the run held (the developer's pause), when it goes on; rejects if `signal` aborts first. */
  gate: (signal: AbortSignal) => Promise<void>;
}

/** Sent instead of the prompt to a session a crash interrupted: the agent already has the task. */
export const INTERRUPTED =
  'You were interrupted before you finished (musher stopped). The task above still stands: pick up where you ' +
  'stopped, check what you already did, finish it and give the required final answer.';

/** Seconds a `ctx.exec` command may run when the call names no timeout. */
const DEFAULT_EXEC_TIMEOUT_S = 600;

export class RunContext implements NodeContext {
  readonly stateDir: string;
  readonly dryRun: boolean;
  readonly baseRef: string | null;
  readonly signal: AbortSignal;
  readonly run: string;
  readonly progress: RunProgress;
  readonly emit: EventSink;
  private asks = 0;
  private readonly redact: Redactor;

  constructor(
    private readonly services: Services,
    readonly node: string,
    readonly workdir: string,
  ) {
    this.redact = services.redactor ?? new Redactor();
    this.stateDir = services.stateDir;
    this.dryRun = services.dryRun;
    this.baseRef = services.baseRef;
    this.signal = services.signal;
    this.emit = services.sink;
    this.run = services.lease.id;
    this.progress = new RunProgress(services.lease, node, this.redact);
  }

  /**
   * The call's answer, kept in progress as it comes; a call that fails throws and leaves only its session there, so the
   * node's re-run goes on in it. The agent and the answer's schema were checked by `Visit`.
   */
  async agent(call: AgentCall): Promise<AgentReply<unknown>> {
    const { runner, lease } = this.services;
    const { label, output } = call;
    const saved = this.progress.agent(call);
    if (saved?.reply) return saved.reply;
    const recovered = saved?.session ?? null; // the node stopped while this agent worked: continue it
    const spec = call.agent;
    const continuePrompt = recovered !== null ? INTERRUPTED : (call.resumePrompt ?? null);
    await this.services.gate(this.signal); // the run held: no agent starts
    lease.assertOwned();
    if (this.dryRun) this.emit(new AgentPrompt(label, spec.name, this.node, call.prompt, call.resumePrompt ?? null));
    let unsafeSession = false;
    const reply = await runner.run(
      {
        spec,
        node: this.node,
        label,
        cwd: call.cwd ?? this.workdir,
        output,
        scenarioPresentation: call.scenarioPresentation,
        prompt: call.prompt,
        resume: recovered ?? call.resume ?? null,
        continuePrompt,
        signal: this.signal,
        onRetry: (details) => this.journal({ kind: 'retry', details }),
      },
      (session) => {
        // Providers report the session asynchronously. Surface a refusal on the awaited result.
        if (!this.progress.session(call, session)) unsafeSession = true;
      },
    );
    this.progress.answer(
      call,
      reply,
      {
        kind: 'agent',
        label,
        agent: spec.name,
        prompt: clip(this.redact.text(call.prompt), PROMPT_MAX),
        resume_prompt: continuePrompt === null ? null : clip(this.redact.text(continuePrompt), PROMPT_MAX),
        answer: clippedAnswer(this.redact.display(reply.value)),
      },
      unsafeSession,
    );
    return reply;
  }

  async exec(argv: readonly string[], opts: ExecOptions = {}): Promise<CommandResult> {
    const args = argv.filter((arg) => arg !== '').map(String);
    const shown = shellJoin(args);
    const safeCommand = this.redact.text(shellJoin(args.map((arg) => this.redact.text(arg))));
    const line = safeCommand.length < 200 ? safeCommand : `${safeCommand.slice(0, 200)}…`;
    const canned = this.dryRun && !opts.inDryRun;
    await this.services.gate(this.signal); // the run held: no command starts
    this.services.lease.assertOwned();
    const log = new ProcessLog(
      this.services.log?.path ?? null,
      this.node,
      'command',
      { runId: this.run, node: this.node },
      this.services.log?.redact,
    );
    log.write('command started', { executable: args[0] ?? null, canned });
    log.phase = 'work';
    try {
      this.emit(new CommandStarted(this.node, line, canned));
      const started = performance.now();
      const launch = canned
        ? null
        : await this.services.runner.sandboxLaunch?.(opts.cwd ?? this.workdir, opts.env ?? {}, this.signal);
      if (!canned && !launch) throw new NodeFailure('commands require an sbx runtime');
      const result = canned
        ? this.canned(shown)
        : await execHost(launch!.argv(args), {
            cwd: opts.cwd ?? this.workdir,
            env: { ...processEnv(), ...opts.env, ...launch!.env },
            timeout: opts.timeout ?? DEFAULT_EXEC_TIMEOUT_S,
            signal: this.signal,
            redact: (text) => this.redact.text(text),
            onOutput: (stream, text) => {
              if (stream === 'stderr' && text.includes('docker hub refresh lock held by another process'))
                log.stderr(text);
              if (!opts.quietOutput) this.emit(new CommandOutput(this.node, stream, text));
            },
          });
      this.journal({
        kind: 'command',
        command: clip(safeCommand, TEXT_MAX),
        exit_code: result.exit_code,
        output: clip(this.redact.text(result.output), OUTPUT_TAIL, 'tail'),
        canned,
      });
      this.emit(new CommandFinished(this.node, line, result.exit_code, (performance.now() - started) / 1000));
      if (result.exit_code !== 0) this.emit(new Info(this.node, `код выхода ${result.exit_code}`, true));
      this.redact.assertSafe(result.output);
      log.finish(result.exit_code === 0 ? 'completed' : 'failed');
      return result;
    } catch (error) {
      log.finish(this.signal.aborted ? 'cancelled' : 'failed');
      throw error;
    }
  }

  async ask(form: Form): Promise<Decision> {
    const shown = request(this.node, form);
    const key = `ask:${++this.asks}`;
    const decision = this.progress.decision(key);
    this.redact.assertSafe(shown);
    if (decision !== undefined) return decide(shown, decision);
    throw new Pause(shown, key);
  }

  effect<T>(key: string, op: Effect<T>): Promise<T> {
    return this.progress.effect(key, op);
  }

  assertOwned(): void {
    this.services.lease.assertOwned();
  }

  revision(cwd?: string): Promise<string> {
    return revision(cwd ?? this.workdir);
  }

  say(text: string, opts: { level?: Level; markdown?: boolean } = {}): void {
    if (!text) return;
    const level = opts.level ?? 'info';
    this.journal({
      kind: 'say',
      text: clip(this.redact.text(text), TEXT_MAX),
      level,
      ...(opts.markdown && { markdown: true }),
    });
    this.emit(new Info(this.node, text, level !== 'info', opts.markdown));
  }

  /** An entry of this step in the run's journal. */
  journal(body: JournalBody): void {
    this.progress.journal(body);
  }

  scratchRepo(repo: string): string {
    return join(this.stateDir, 'dry-run-repos', basename(repo));
  }

  /** The dry-run answer: by node id (a sub-graph's node: its own id too), a list by call number (the last repeats). */
  private canned(shown: string): CommandResult {
    let answer = scripted(this.services.commands, this.node);
    if (Array.isArray(answer)) {
      const calls = this.services.commandCalls.get(this.node) ?? 0;
      this.services.commandCalls.set(this.node, calls + 1);
      answer = answer.length ? answer[Math.min(calls, answer.length - 1)] : undefined;
    }
    const record = typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>) : {};
    const output = textOf(record.stdout ?? `[dry-run] ${shown}`); // the yaml says `stdout`, as it always has
    return { output, exit_code: Number(record.exit_code ?? 0) };
  }
}

function processEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
}
