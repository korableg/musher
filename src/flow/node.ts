/**
 * What a step's actions get to work with: the node's context (`NodeContext`) — agents, commands, forms, work done
 * once (musher's commit), progress kept while the step runs — and the shapes they trade in. An action that can't be
 * performed (an agent that failed, a command that couldn't run or didn't finish) throws (`NodeFailure`): the run fails
 * at the node; a command's exit code is a result. `Pause` stops the run on a form.
 */

import type { ZodType } from 'zod';
import type { EventSink } from '../core/events.ts';
import type { AgentSpec } from './agent.ts';
import type { Decision, Form, FormRequest, Level } from './form.ts';
import type { AnswerSchema } from './schema.ts';

/** Assigned in request order, before any asynchronous work such as inspecting a checkout. */
export interface AgentCallKey {
  readonly label: string;
  readonly ordinal: number;
}

export interface AgentCall extends AgentCallKey {
  /** Old runs numbered parallel calls after checking the filesystem, possibly out of order. */
  unorderedLegacy?: boolean;
  agent: AgentSpec; // the agent as musher runs it: the scenario's, converted by `scenario/agent.ts`
  prompt: string;
  output: AnswerSchema;
  resume?: string | null; // a provider-tagged session to continue (`s.sessions[...]`)
  resumePrompt?: string; // sent instead of `prompt` when the session does continue (same provider)
  cwd?: string; // default: the node's workdir
  scenarioPresentation?: boolean;
}

export interface AgentReply<T> {
  value: T; // the structured answer, or the text
  text: string;
  sessionId: string | null; // provider-tagged: `anthropic:<id>`
  costUsd: number | null;
}

/** A command that ran and exited, whatever its code. */
export interface CommandResult {
  output: string; // stdout and stderr together, ANSI colours stripped, trimmed
  exit_code: number;
}

export interface ExecOptions {
  cwd?: string; // default: the node's workdir
  env?: Readonly<Record<string, string>>;
  timeout?: number; // seconds, default 600
  inDryRun?: boolean; // runs for real in a dry run too; else musher.dry-run.yaml `commands:` answers by the node id
  /** Suppress live stdout/stderr events only; keep the result, journal and failure reporting. Default false. */
  quietOutput?: boolean;
}

/** Values kept while the node runs and dropped when it finishes: what a re-run of an interrupted node reuses. */
export interface NodeProgress {
  get<T>(key: string, schema: ZodType<T>): T | undefined;
  set(key: string, value: unknown): void;
}

/** Work musher does once per run (its commit): `check` finds it done by an earlier, interrupted attempt. */
export interface Effect<T> {
  check(): Promise<T | undefined>;
  perform(): Promise<T>;
}

/** Everything a node may do while it runs. */
export interface NodeContext {
  readonly run: string;
  readonly node: string;
  readonly stateDir: string;
  readonly dryRun: boolean;
  readonly baseRef: string | null; // --base
  readonly workdir: string; // the run's repo (`input.repo`): where an action without its own cwd works
  readonly signal: AbortSignal;
  /** Recheck after asynchronous work, before touching the checkout. */
  assertOwned(): void;

  /**
   * Runs an agent; its session id is kept in the node's progress as soon as the provider tells it, its answer once it
   * comes (a re-run of the node gets the same; one with only a session goes on in it). A call that fails throws.
   */
  agent(call: AgentCall): Promise<AgentReply<unknown>>;
  /**
   * A program on the host, no shell: an empty argument is dropped (an optional flag left out). One that can't run or
   * doesn't finish throws (`NodeFailure`).
   */
  exec(argv: readonly string[], opts?: ExecOptions): Promise<CommandResult>;
  /** Asks the developer: the run stops with the form, `resume` brings the answer and runs the node again. */
  ask(form: Form): Promise<Decision>;
  readonly progress: NodeProgress;
  effect<T>(key: string, op: Effect<T>): Promise<T>;
  /** The tree hash of a worktree (default: the node's): what results are stamped with. */
  revision(cwd?: string): Promise<string>;
  /** A line in the run's log, under the node's name, and an entry of the run's journal (default level "info"). */
  say(text: string, opts?: { level?: Level; markdown?: boolean }): void;
  readonly emit: EventSink;
  /** Where a dry run puts the throwaway repo standing in for `repo`. */
  scratchRepo(repo: string): string;
}

/** An action that can't be performed (the provider's `AgentRunError`, a command that couldn't run): the node fails. */
export class NodeFailure extends Error {
  override name = 'NodeFailure';
}

/** Thrown by `ctx.ask` when the form has no answer yet: the run stops, waiting. Never catch it in a node. */
export class Pause extends Error {
  override name = 'Pause';
  constructor(
    readonly form: FormRequest,
    readonly key: string,
  ) {
    super(`waiting for an answer to ${form.node}`);
  }
}
