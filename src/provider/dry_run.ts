/**
 * Canned agents for exercising a flow and its clients without tokens, from `musher.dry-run.yaml`:
 *
 * ```yaml
 * agents:                 # node id → answer, overlaid on one built from the call's schema (it must fit it)
 *   plan: [{...}, {...}]  # a list: by call number (the last one repeats)
 *   quality_review: {fresh: {...}, resumed: {...}}   # by whether the call continues a session
 *   review: {text: "..."} # a free-text answer is an object too (`{text}`); musher's own text turns take `text`
 * commands:               # node id → {stdout, exit_code} (a list: one per call) — answered by the engine's exec
 *   mr: {stdout: "https://…/merge_requests/1"}
 * ```
 *
 * A node of a sub-graph (`notes.code`) is looked up by its full id, then by its own id (`code`), then by the agent's
 * name — one answer serves the node in every flow it is in; the call counters stay per full id.
 *
 * An agent with a writable repo leaves a file in its cwd (`<label>.txt`), so commits and merges are exercised for real.
 * The developer's talk with an agent (`interventions.ts`, told by `AgentRun.turn`) is canned too: a dialog turn answers
 * the message, an instruction is acknowledged before the usual answer; neither takes a call number. `interrupt()` ends
 * a turn at once.
 * An agent given attachments says so (their names) before it works.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parse } from 'yaml';
import { errorMessage } from '../core/errors.ts';
import {
  AgentFinished,
  AgentModel,
  AgentStarted,
  AgentText,
  AgentThinking,
  AgentToolCall,
  type AgentEvent,
} from '../core/events.ts';
import { fieldOf, textOf } from '../core/json.ts';
import { EventQueue } from '../core/queue.ts';
import { AgentRunError, type AgentProvider, type AgentResult, type AgentRun, type AgentSession } from './base.ts';
import { fake } from './fake.ts';

export interface DryRunScript {
  agents?: Record<string, unknown>;
  commands?: Record<string, unknown>;
}

/** `musher.dry-run.yaml` next to the config; missing: nothing canned. */
export function loadScript(path: string): DryRunScript {
  if (!existsSync(path)) return {};
  const data: unknown = parse(readFileSync(path, 'utf8'), { merge: true }); // `<<: *answer` shares a canned answer
  return typeof data === 'object' && data !== null ? (data as DryRunScript) : {};
}

export class DryRunProvider implements AgentProvider {
  private readonly calls = new Map<string, number>();
  private readonly resumed = new Map<string, boolean>(); // the task's own turn continued a session (`{fresh, resumed}`)

  constructor(
    private readonly script: DryRunScript = {},
    private readonly delay = 0,
    private readonly redact: (text: string) => string = (text) => text,
  ) {}

  start(run: AgentRun): AgentSession {
    const key = run.node ?? run.spec.name;
    const talk = run.turn !== undefined && run.turn.kind !== 'task';
    // a turn of the developer's talk with the agent is the same call: no canned answer of its own
    const call = talk ? (this.calls.get(key) ?? 1) : (this.calls.get(key) ?? 0) + 1;
    this.calls.set(key, call);
    if (!talk) this.resumed.set(key, run.resume !== null);
    const events = new EventQueue<AgentEvent>();
    const stop = new AbortController(); // interrupt(): the canned turn ends at once
    const signal = AbortSignal.any([run.signal, stop.signal]);
    const resumed = this.resumed.get(key) ?? run.resume !== null;
    const result = this.work({ ...run, signal }, key, call, resumed, events).finally(() => events.close());
    result.catch(() => undefined); // the runner awaits it
    return {
      events,
      sessionId: Promise.resolve(`dry-${key}`),
      result,
      interrupt: async () => stop.abort(new Error('interrupted')),
    };
  }

  private async work(
    run: AgentRun,
    key: string,
    call: number,
    resumed: boolean,
    events: EventQueue<AgentEvent>,
  ): Promise<AgentResult> {
    const name = run.label;
    events.push(new AgentStarted(name, run.spec.name));
    events.push(new AgentModel(name, run.spec.model, run.spec.effort ?? ''));
    const attached = (run.attachments ?? []).map((a) => `${a.name} (${a.kind === 'image' ? 'картинка' : 'файл'})`);
    if (attached.length)
      events.push(new AgentText(name, `[dry-run] ${run.spec.name} получил вложения: ${attached.join(', ')}`));
    const { turn } = run;
    if (turn?.kind === 'dialog') {
      const text = `[dry-run] ${run.spec.name} отвечает разработчику: ${turn.message}`;
      events.push(new AgentText(name, text));
      events.push(new AgentFinished(name, 0, 1, 0, false));
      return { text, sessionId: `dry-${key}`, costUsd: 0, turns: 1, structured: null };
    }
    if (turn?.kind === 'instruction')
      events.push(new AgentText(name, `[dry-run] ${run.spec.name} учитывает указание: ${turn.message}`));
    events.push(new AgentThinking(name, `[dry-run] ${run.spec.name} думает, с чего начать…`));
    events.push(new AgentToolCall(name, 'Read', run.cwd));
    if (this.delay) await sleep(this.delay, undefined, { signal: run.signal });
    events.push(new AgentText(name, `[dry-run] ${run.spec.name} working…`));
    if (this.delay) await sleep(this.delay, undefined, { signal: run.signal });
    if (run.spec.sandbox === 'write' && existsSync(run.cwd)) {
      const prompt = this.redact(run.prompt);
      const digest = createHash('sha256').update(prompt).digest('hex');
      writeFileSync(join(run.cwd, `${name.replaceAll(':', '-')}.txt`), `${prompt.slice(0, 200)}\nsha256:${digest}\n`);
    }
    const canned = this.canned(key, run.spec.name, call, resumed);
    let structured: unknown = null;
    if (run.output !== null) {
      try {
        structured = fake(run.output, canned);
      } catch (error) {
        throw new AgentRunError(name, errorMessage(error));
      }
    }
    const text =
      run.output !== null
        ? JSON.stringify(structured, null, 2)
        : textOf(fieldOf(canned, 'text') ?? `[dry-run] report from ${name}`);
    if (run.scenarioPresentation && run.output !== null) events.push(new AgentText(name, text, 'scenario'));
    events.push(new AgentFinished(name, 0, 1, 0, false));
    return { text, sessionId: `dry-${key}`, costUsd: 0, turns: 1, structured };
  }

  private canned(key: string, agent: string, call: number, resumed: boolean): unknown {
    const agents = this.script.agents ?? {};
    const answers = scripted(agents, key) ?? agents[agent];
    if (Array.isArray(answers)) return answers.length ? answers[Math.min(call, answers.length) - 1] : undefined;
    if (typeof answers === 'object' && answers !== null && ('fresh' in answers || 'resumed' in answers)) {
      return fieldOf(answers, resumed ? 'resumed' : 'fresh');
    }
    return answers;
  }
}

/** The script's entry for a node: by its full id, else by its id without the sub-graph's name (`mig.code` → `code`). */
export function scripted(script: Readonly<Record<string, unknown>>, node: string): unknown {
  if (node in script) return script[node];
  const own = node.slice(node.lastIndexOf('.') + 1);
  return own in script ? script[own] : undefined;
}
