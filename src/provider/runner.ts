/**
 * The plain `AgentRunner`: every agent on the provider its spec names, its events into the sink, its session id
 * reported as soon as the provider knows it, the answer checked against the schema (`AnswerSchema.check`). Interventions and the sbx runtime are
 * later layers around it (or around the providers it is given).
 */

import { z } from 'zod';
import type { ProviderName } from '../config/model.ts';
import type { EventSink } from '../core/events.ts';
import type { AgentSpec } from '../flow/agent.ts';
import type { AgentReply } from '../flow/node.ts';
import type { AnswerSchema } from '../flow/schema.ts';
import { AgentRunError, ownSession, tagSession, type AgentProvider, type AgentResult, type Launch } from './base.ts';
import { ProviderFailure, type ProviderFailureInfo } from './failure.ts';

// --- the seam between the engine and the session's runner ---------------------------------------------------------

/** What `ctx.agent` hands to the session's runner. */
export interface AgentInvocation<T> {
  spec: AgentSpec; // the whole agent: a scenario's call's, or the supervisor's
  node: string;
  label: string;
  cwd: string;
  output: AnswerSchema<T> | null; // null: the answer is the agent's text
  scenarioPresentation?: boolean;
  prompt: string; // a fresh session's
  resume: string | null; // provider-tagged
  /** Sent instead of `prompt` when `resume` continues (same provider): the node's own, or "you were interrupted". */
  continuePrompt: string | null;
  signal: AbortSignal;
  onRetry?: (details: ProviderFailureInfo) => void;
}

/** Runs agents for the engine; the session provides it (providers, the sbx runtime, interventions — or the dry run). */
export interface AgentRunner {
  run<T>(call: AgentInvocation<T>, onSession: (tagged: string) => void): Promise<AgentReply<T>>;
  sandboxLaunch?(cwd: string, env: Readonly<Record<string, string>>, signal: AbortSignal): Promise<Launch>;
  /** Before a start/resume runs its nodes; a failure refuses the run. A runner wrapping another one passes both on. */
  open?(): Promise<void>;
  /** After the start/resume, however it ended: what its calls started (the sbx runtime) stopped. */
  close?(): Promise<void>;
}

/** A provider by its name. */
export type ProviderFactory = (name: ProviderName) => AgentProvider;

export class ProviderRunner implements AgentRunner {
  constructor(
    private readonly providers: ProviderFactory,
    private readonly sink: EventSink,
  ) {}

  async run<T>(call: AgentInvocation<T>, onSession: (tagged: string) => void): Promise<AgentReply<T>> {
    try {
      return await this.attempt(call, onSession, 1);
    } catch (error) {
      if (!(error instanceof ProviderFailure) || !error.retryable || call.signal.aborted) throw error;
      call.onRetry?.(error.details);
      call.signal.throwIfAborted();
      return this.attempt(call, onSession, 2);
    }
  }

  private async attempt<T>(
    call: AgentInvocation<T>,
    onSession: (tagged: string) => void,
    attempt: number,
  ): Promise<AgentReply<T>> {
    const { spec } = call;
    const resume = ownSession(call.resume, spec.provider); // another provider's session starts afresh
    const stop = new AbortController();
    const session = this.providers(spec.provider).start({
      spec,
      attempt,
      prompt: resume !== null && call.continuePrompt !== null ? call.continuePrompt : call.prompt,
      cwd: call.cwd,
      label: call.label,
      resume,
      node: call.node,
      output: call.output,
      scenarioPresentation: call.scenarioPresentation,
      signal: AbortSignal.any([call.signal, stop.signal]),
      instructions: '', // the router fills these in (`SbxRuntime.prepare`)
      launch: null,
    });
    let tagged: string | null = null;
    let active = true;
    void session.sessionId.then(
      (id) => {
        if (!active) return;
        tagged = tagSession(spec.provider, id);
        try {
          onSession(tagged);
        } catch (error) {
          stop.abort(error);
        }
      },
      () => undefined, // a session that never started: `result` says why
    );
    const pump = (async () => {
      for await (const event of session.events) this.sink(event);
    })();
    // A session may never get an id. A failed save takes precedence over the resulting cancellation or retry.
    const [outcome, events] = await Promise.allSettled([session.result, pump]);
    active = false;
    stop.signal.throwIfAborted();
    if (outcome.status === 'rejected') throw outcome.reason;
    if (events.status === 'rejected') throw events.reason;
    const result = outcome.value;
    const sessionId = result.sessionId !== null ? tagSession(spec.provider, result.sessionId) : tagged;
    return { value: this.answer(call, result), text: result.text, sessionId, costUsd: result.costUsd };
  }

  private answer<T>(call: AgentInvocation<T>, result: AgentResult): T {
    if (call.output === null) return result.text as T;
    const parsed = call.output.check.safeParse(result.structured);
    if (!parsed.success)
      throw new AgentRunError(call.label, `the answer doesn't fit its schema:\n${z.prettifyError(parsed.error)}`);
    return parsed.data;
  }
}
