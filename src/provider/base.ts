/**
 * What musher needs from a model provider: start one agent run, stream its work, tell its session id as soon as it is
 * known, return its report. Intervention (the supervisor, `@agent` dialogs, instructions) lives above providers, in
 * the `AgentRunner` the session gives the engine.
 */

import type { Attachment } from '../core/attachments.ts';
import type { AgentEvent } from '../core/events.ts';
import type { AgentSpec } from '../flow/agent.ts';
import { NodeFailure } from '../flow/node.ts';
import type { AnswerSchema } from '../flow/schema.ts';

/** One turn of an agent on its session: the call's own prompt, or the developer stepping in (`interventions.ts`). */
export type Turn =
  | { kind: 'task'; prompt: string } // the call's own prompt: the turn ends with the answer the schema asks for
  | { kind: 'dialog'; message: string } // a reply to the developer: text only, no answer schema
  | { kind: 'instruction'; message: string } // back to the task with the instruction taken into account
  | { kind: 'continue' }; // back to the task as it was

/** One agent invocation as a provider sees it. */
export interface AgentRun {
  attempt?: number;
  spec: AgentSpec;
  prompt: string;
  cwd: string;
  label: string; // shown in the log
  resume: string | null; // the provider's own session id to continue
  node: string | null; // the node that runs it (dry-run answers are scripted per node)
  output: AnswerSchema | null; // the answer's schema; null: text (musher's own talk with an agent only)
  scenarioPresentation?: boolean;
  signal: AbortSignal;
  /** What the agent starts with on top of the provider's own prompt: the layer preamble, the conventions, its role. */
  instructions: string;
  /** The runtime launch, filled in by the router. */
  launch: Launch | null;
  /** Local skills-only plugin root. Codex discovers the same tree under its skills/ child. */
  skillPlugin?: string;
  /**
   * The developer's attachments the prompt names (the engine's `withAttachments` fills them in, the prompt's tokens
   * swapped for lines naming them): the images go to the model as images; every file is at its path in the container.
   */
  attachments?: readonly Attachment[];
  /**
   * Which turn of the developer's talk this `start()` is; absent or `task` — the call's own prompt (providers started
   * outside `withInterventions` never set it).
   */
  turn?: Turn;
}

/** Starts a provider CLI with its runtime's stdio transport. */
export interface Launch {
  readonly name: string;
  /** Host argv running the guest CLI command. */
  argv(command: readonly string[]): string[];
  /** Environment additions for the host transport process. */
  readonly env: Readonly<Record<string, string>>;
}

export interface AgentResult {
  text: string;
  sessionId: string | null;
  costUsd: number | null;
  turns: number;
  structured: unknown; // the structured answer when `output` was given, not yet validated
}

/**
 * A running agent. `events` ends when `result` settles; `sessionId` resolves as soon as the provider knows it
 * (Claude: the first message, Codex: `thread/start`) — the engine keeps it right away, so a crash mid-node continues
 * the session.
 */
export interface AgentSession {
  readonly events: AsyncIterable<AgentEvent>;
  readonly sessionId: Promise<string>;
  readonly result: Promise<AgentResult>;
  /** Stops the turn; `result` then settles promptly (an interrupted turn's answer is dropped by `interventions.ts`). */
  interrupt(): Promise<void>;
}

export interface AgentProvider {
  start(run: AgentRun): AgentSession;
}

export class AgentRunError extends NodeFailure {
  override name = 'AgentRunError';
  constructor(
    readonly agent: string,
    readonly detail: string,
  ) {
    super(`${agent}: ${detail}`);
  }
}

/** Sessions in the state are tagged with their provider (`openai:<thread>`). */
export function tagSession(provider: string, id: string): string {
  return `${provider}:${id}`;
}

/**
 * The provider's own id from a tagged session; null when it belongs to another provider (the agent moved) or isn't
 * tagged — that session can't be continued and starts afresh.
 */
export function ownSession(session: string | null | undefined, provider: string): string | null {
  const at = (session ?? '').indexOf(':');
  if (at < 0) return null;
  const own = (session ?? '').slice(0, at);
  const id = (session ?? '').slice(at + 1);
  return own === provider && id ? id : null;
}
