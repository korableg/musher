/**
 * The run's supervisor (musher.yaml `supervisor:`): a message the developer writes while a run works goes to it unless
 * it is for an agent (`Engine.message`). It answers the developer, keeps what holds for the rest of the run as a remark
 * (the scenario takes it into its data when the step commits, where every later prompt sees it) and passes
 * instructions on to the agents working now. The engine has one for all its start/resumes: it remembers the talk.
 *
 * It reads nothing of the scenario's: its prompt (musher.yaml `supervisor.prompt`, else musher's `SUPERVISOR_PROMPT`)
 * gets musher's variables only — the message, the step and the agents at work, the latest output, and of the run
 * (`RunView`): its workspace, the params and musher's journal of it (`run_journal.ts`).
 */

import { z } from 'zod';
import type { AgentSpec } from '../config/agents.ts';
import { Info, type EventSink, type FlowEvent } from '../core/events.ts';
import type { Templates } from '../core/template.ts';
import type { Workspace } from '../flow/actions/git.ts';
import { AgentRunError } from '../provider/base.ts';
import type { Interventions } from '../provider/interventions.ts';
import { type AgentRunner } from '../provider/runner.ts';
import { zodAnswer } from '../provider/schema.ts';
import { SUPERVISOR_PROMPT } from './supervisor_prompt.ts';

export const SOURCE = 'supervisor';

const Instruction = z.object({
  agent: z.string().describe('One of the agents working now, exactly as listed.'),
  text: z
    .string()
    .describe(
      "What the agent must take into account, in English and self-contained: the agent doesn't see the " +
        "developer's message.",
    ),
});

const SupervisorRouting = z.object({
  reply: z
    .string()
    .describe(
      'Your answer to the developer, in their language: the answer to their question, or what you did with the ' +
        'message. One to three sentences.',
    ),
  remark: z
    .string()
    .nullable()
    .describe(
      'The message as a remark for the rest of the run, in English and self-contained, when it says how the change ' +
        'must be or be done: from now on it overrides the plan for every agent. Null for a question, or for what ' +
        "doesn't hold beyond this moment.",
    ),
  instructions: z
    .array(Instruction)
    .describe('Instructions to the agents working now that must act on the message at once. Empty when none must.'),
});
type SupervisorRouting = z.output<typeof SupervisorRouting>;

/** What the supervisor reads of the run: its prompt's variables of the run, and where the run works. */
export interface RunView {
  vars: {
    workspace: Workspace | null; // the last checkpoint's view's
    params: Readonly<Record<string, unknown>>; // musher.yaml's, --set over them
    journal: string; // `journalText`
  };
  cwd: string;
}

interface SupervisorOptions {
  spec: AgentSpec; // musher.yaml's `supervisor:`
  prompt: string | null; // a nunjucks file relative to the config; null: musher's `SUPERVISOR_PROMPT`
  hub: Interventions;
  /** A runner whose agents get no inbox: the supervisor itself is never interrupted. */
  runner: AgentRunner;
  templates: Templates;
  view: () => Promise<RunView | null>;
  node: () => string | null; // the node working now
  sink: EventSink;
  signal?: () => AbortSignal | null; // the start/resume's of the moment (Ctrl-C)
}

/** One message at a time; within one process the supervisor continues its session, so it remembers the talk. */
export class Supervisor {
  private session: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: SupervisorOptions) {}

  /** Routes one message; null: the supervisor couldn't (said in the output). */
  handle(message: string): Promise<SupervisorRouting | null> {
    const next = this.queue.then(() => this.route(message));
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The messages it is routing, waited for — `ms` at most. */
  async settle(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.queue, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  }

  private async route(message: string): Promise<SupervisorRouting | null> {
    const { opts } = this;
    const view = await opts.view();
    if (view === null) {
      opts.sink(new Info(SOURCE, 'состояние прогона ещё неизвестно — сообщение не обработано', true));
      return null;
    }
    const running = opts.hub.running.filter((name) => name !== opts.spec.name);
    const vars = { ...view.vars, message, node: opts.node() ?? '', running, activity: [...opts.hub.activity] };
    const prompt =
      opts.prompt === null
        ? opts.templates.render(SUPERVISOR_PROMPT, vars)
        : opts.templates.renderFile(opts.prompt, vars);
    try {
      const reply = await opts.runner.run(
        {
          spec: opts.spec,
          node: SOURCE,
          label: opts.spec.name,
          cwd: view.cwd,
          output: zodAnswer(SupervisorRouting),
          prompt,
          resume: this.session,
          continuePrompt: null,
          signal: opts.signal?.() ?? new AbortController().signal,
        },
        (session) => void (this.session = session),
      );
      this.session = reply.sessionId ?? this.session;
      this.apply(reply.value);
      return reply.value;
    } catch (error) {
      if (!(error instanceof AgentRunError)) throw error;
      opts.sink(new Info(SOURCE, `не ответил (${error.message}); можно написать агенту напрямую`, true));
      return null;
    }
  }

  private apply(routing: SupervisorRouting): void {
    const { hub, sink } = this.opts;
    if (routing.reply.trim()) sink(new Info(SOURCE, routing.reply.trim()));
    if (routing.remark?.trim()) {
      hub.remark(routing.remark);
      sink(new Info(SOURCE, `замечание на весь прогон: ${routing.remark.trim()}`));
    }
    for (const instruction of routing.instructions) {
      if (hub.instruct(instruction.agent, instruction.text))
        sink(new Info(SOURCE, `→ ${instruction.agent}: ${instruction.text}`));
      else sink(new Info(SOURCE, `${instruction.agent} уже не работает — указание не доставлено`, true));
    }
  }
}

/** A line of the run's output as the supervisor reads it. */
export function activity(event: FlowEvent): string | null {
  switch (event.kind) {
    case 'developer_message':
      return event.via === 'direct' ? `developer → ${event.to.join(', ')}: ${event.text || '(go on)'}` : null;
    case 'node_started':
      return `[node ${event.node} started]`;
    case 'node_finished': {
      const how = `${event.skipped ? 'passed by' : 'finished'}${event.outcome ? `: ${event.outcome}` : ''}`;
      return `[node ${event.node} ${how}${event.goto ? ` → ${event.goto}` : ''}]`;
    }
    case 'agent_text':
      return `${event.agent}: ${event.text}`;
    case 'info':
      return `${event.source}: ${event.text}`;
    default:
      return null;
  }
}
