/**
 * The developer's messages to running agents. While a run works, the engine's `message()` sends them here; every
 * running agent has an inbox. A message stops the agent's turn: an instruction (the supervisor's routing) is taken into
 * account and the agent goes on to its answer; a dialog message starts a talk with the developer, until an empty
 * message sends the agent back to its task (`converse`); a pause holds the agent until the developer lets it go on.
 * Remarks — what the developer said that holds for the rest of the run — go to whoever listens (`onRemark`: the run
 * going on, which hands them to the scenario) and wait here while nobody does.
 *
 * It works on any provider through `withInterventions(provider, hub)`: every turn of the talk is a `start()` of its
 * own on the same session (`resume`) with its prompt (`promptOf`) and which turn it is (`AgentRun.turn`), the running
 * one is stopped with `interrupt()` — nothing else of a provider (sessions have no "send a message" of their own).
 */

import type { AgentEvent } from '../core/events.ts';
import { deferred, EventQueue } from '../core/queue.ts';
import type { AgentProvider, AgentResult, AgentRun, AgentSession, Turn } from './base.ts';
import { DRAIN_SECONDS } from './turn.ts';

/** The supervisor's view of the run: at most this many lines, each cut to this many chars. */
const ACTIVITY_MAX_LINES = 60;
const ACTIVITY_LINE_MAX_CHARS = 400;

const DIALOG = `The developer interrupted your work with this message:

{message}

Answer the developer. Look at the code if you need to. Don't go on with your task yet, and change files only if \
the developer asks you to: they will tell you when to continue.`;

export const CONTINUE = `The developer says to go on. Continue your original task from where you stopped, taking the \
discussion above into account, and finish it with the final answer the task asks for.`;

const INSTRUCTION = `The developer interrupted your work with this instruction (passed on by the run's supervisor):

{message}

It overrides your task and the plan where they differ. Take it into account, continue your original task from where \
you stopped, and finish it with the final answer the task asks for.`;

/** The prompt the agent gets for a turn: the task's own, or the developer's message put in its intervention prompt. */
export function promptOf(turn: Turn): string {
  switch (turn.kind) {
    case 'task':
      return turn.prompt;
    case 'dialog':
      return DIALOG.replace('{message}', () => turn.message);
    case 'instruction':
      return INSTRUCTION.replace('{message}', () => turn.message);
    case 'continue':
      return CONTINUE;
  }
}

/**
 * A dialog message (empty: back to the task); an `instruction` to take into account and go on; a `pause` that stops
 * the agent's turn and holds it; `continue` — the hold over (nothing to an agent that isn't held).
 */
type MessageKind = 'dialog' | 'instruction' | 'pause' | 'continue';

export interface Message {
  text: string;
  kind: MessageKind;
}

export function message(text: string, kind: MessageKind = 'dialog'): Message {
  return { text, kind };
}

/** Where a running agent is: at work, waiting for the developer's reply in a dialog, or held by a pause. */
type InboxState = 'working' | 'waiting' | 'paused';

/** One running agent's messages, and where it is. */
export class Inbox {
  state: InboxState = 'working';
  spoke = 0; // the hub's tick of the agent's latest text or tool call (0: none yet)
  private readonly queue: Message[] = [];
  private readonly takers: ((m: Message) => void)[] = [];

  constructor(private readonly changed: () => void = () => undefined) {}

  put(m: Message | string): void {
    const item = typeof m === 'string' ? message(m) : m;
    const taker = this.takers.shift();
    if (taker) taker(item);
    else this.queue.push(item);
  }

  /** The next message; with `signal`, giving up leaves the queue as it was (nothing taken). */
  take(signal?: AbortSignal): Promise<Message> {
    const ready = this.queue.shift();
    if (ready !== undefined) return Promise.resolve(ready);
    return new Promise((resolve, reject) => {
      const taker = (m: Message) => {
        signal?.removeEventListener('abort', abort);
        resolve(m);
      };
      const abort = () => {
        const at = this.takers.indexOf(taker);
        if (at >= 0) this.takers.splice(at, 1);
        reject(signal?.reason ?? new Error('aborted'));
      };
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
      this.takers.push(taker);
    });
  }

  /** The developer's next message in a dialog (empty: back to the task), or to a held agent; `signal` gives up. */
  async reply(paused = false, signal?: AbortSignal): Promise<Message> {
    this.state = paused ? 'paused' : 'waiting';
    this.changed();
    try {
      return await this.take(signal);
    } finally {
      this.state = 'working';
      this.changed();
    }
  }

  /** Waiting for the developer's reply in a dialog. */
  get waiting(): boolean {
    return this.state === 'waiting';
  }

  /** The hold over: a pause not taken yet is dropped, else the agent is told to go on. */
  release(): void {
    const pause = this.queue.findIndex((m) => m.kind === 'pause');
    if (pause >= 0) this.queue.splice(pause, 1);
    else this.put(message('', 'continue'));
  }

  get pending(): number {
    return this.queue.length;
  }
}

/**
 * The inboxes of the agents running now, by their label; the remarks nobody took yet; the run's recent output, for
 * whoever routes the developer's messages.
 */
export class Interventions {
  readonly activity: string[] = [];
  private readonly inboxes = new Map<string, Inbox>();
  private remarks: string[] = [];
  private readonly remarked = new Set<(text: string) => void>();
  private readonly listeners = new Set<() => void>();
  private tick = 0;

  open(agent: string): Inbox {
    const inbox = new Inbox(() => this.changed());
    this.inboxes.set(agent, inbox);
    this.changed();
    return inbox;
  }

  close(agent: string, inbox: Inbox): void {
    if (this.inboxes.get(agent) === inbox) this.inboxes.delete(agent);
    this.changed();
  }

  get running(): string[] {
    return [...this.inboxes.keys()];
  }

  /** The agents waiting for the developer's reply. */
  get waiting(): string[] {
    return [...this.inboxes].filter(([, inbox]) => inbox.waiting).map(([name]) => name);
  }

  /** The running agents, the current one first (`currentAgent`), the rest in the order they started. */
  recipients(): string[] {
    const current = currentAgent(
      [...this.inboxes].map(([label, inbox]) => ({ label, waiting: inbox.waiting, spoke: inbox.spoke })),
    );
    return current === null ? [] : [current, ...this.running.filter((name) => name !== current)];
  }

  /**
   * A dialog message: to `to` (those of them running), else `@agent text` — to that agent; otherwise to the agents
   * waiting for a reply, or, when none is, to every running one. Empty text without `to` only reaches the waiting ones
   * (back to the task). Returns who got it and the text (without its `@agent`).
   */
  send(raw: string, to?: readonly string[]): { to: string[]; text: string } {
    let text = raw.trim();
    const named = to === undefined ? addressed(text) : null;
    let targets: string[];
    if (to !== undefined) {
      targets = to.filter((name) => this.inboxes.has(name));
    } else if (named !== null) {
      text = named.body;
      targets = this.inboxes.has(named.name) ? [named.name] : [];
    } else if (this.waiting.length || !text) {
      targets = this.waiting;
    } else {
      targets = this.running;
    }
    for (const name of targets) this.inboxes.get(name)?.put(text);
    return { to: targets, text };
  }

  /** Every running agent's turn stopped, the agent held until `continueAll` (a pause). Returns who. */
  pauseAll(): string[] {
    for (const inbox of this.inboxes.values()) inbox.put(message('', 'pause'));
    return this.running;
  }

  /** The pause over: every running agent goes on with its task (an agent the developer talks to — after the talk). */
  continueAll(): void {
    for (const inbox of this.inboxes.values()) inbox.release();
  }

  /** The agent said something (its text, a tool call): who is current follows. */
  spoke(inbox: Inbox): void {
    inbox.spoke = ++this.tick;
  }

  /** An instruction to one running agent; false: it isn't running (any more). */
  instruct(agent: string, text: string): boolean {
    const inbox = this.inboxes.get(agent);
    if (inbox === undefined || !text.trim()) return false;
    inbox.put(message(text.trim(), 'instruction'));
    return true;
  }

  /** A remark for the rest of the run: to the listeners, else kept until one subscribes. */
  remark(text: string): void {
    const remark = text.trim();
    if (!remark) return;
    if (this.remarked.size === 0) this.remarks.push(remark);
    for (const listener of this.remarked) listener(remark);
  }

  /**
   * The remarks as they come (the engine's `remarks` option): the ones kept so far at once, then each new one while
   * subscribed. The function returned unsubscribes.
   */
  onRemark(listener: (text: string) => void): () => void {
    this.remarked.add(listener);
    const kept = this.remarks;
    this.remarks = [];
    for (const remark of kept) listener(remark);
    return () => void this.remarked.delete(listener);
  }

  /** A line of the run's output, kept for the supervisor's view of what is going on. */
  note(line: string): void {
    if (!line.trim()) return;
    this.activity.push(line.trim().slice(0, ACTIVITY_LINE_MAX_CHARS));
    if (this.activity.length > ACTIVITY_MAX_LINES) this.activity.shift();
  }

  /** Called whenever who runs or waits changes (the engine's `DialogChanged`). */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Who runs or waits changed (an agent started or ended, a dialog or a hold started or ended). */
  changed(): void {
    for (const listener of this.listeners) listener();
  }
}

/**
 * The agent a developer's message is most likely for, of the running ones (in the order they started): the one
 * waiting for the developer's reply, else the one that said something last, else the last started; null — none runs.
 * Of several waiting ones, the one that said something last.
 */
export function currentAgent(agents: readonly { label: string; waiting: boolean; spoke: number }[]): string | null {
  const waiting = agents.filter((agent) => agent.waiting);
  const pool = waiting.length ? waiting : agents;
  let current = pool.at(-1);
  for (const agent of pool) if (agent.spoke > (current?.spoke ?? 0)) current = agent;
  return current?.label ?? null;
}

/**
 * How a watched turn ended: on its own, with its result; or stopped by the developer's `message`, with what it did
 * by then — null when it didn't wind down (it was dropped).
 */
export type Watched<R> = { kind: 'finished'; result: R } | { kind: 'interrupted'; result: R | null; message: Message };

/**
 * Runs one turn of an agent (`work`); a message arriving meanwhile interrupts it. Empty messages don't interrupt, a
 * pause does. An interrupted turn that doesn't wind down within `drain` seconds — or fails winding down — is
 * dropped: its result is null.
 */
export async function watch<R>(
  work: Promise<R>,
  inbox: Inbox | null,
  interrupt: (deadline: number) => Promise<unknown>,
  drain = DRAIN_SECONDS,
): Promise<Watched<R>> {
  if (inbox === null) return { kind: 'finished', result: await work };
  const done = work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  for (;;) {
    const stop = new AbortController();
    const arrived = inbox.take(stop.signal).then((m) => ({ message: m }));
    arrived.catch(() => undefined); // given up below when the turn ends first
    const first = await Promise.race([done, arrived]);
    if ('message' in first) {
      if (!first.message.text && first.message.kind !== 'pause') continue; // nothing to stop for
      // A transport may never acknowledge the interrupt. Only the end of the turn matters.
      const deadline = performance.now() + drain * 1000;
      void Promise.resolve()
        .then(() => interrupt(deadline))
        .catch(() => undefined);
      const wound = await until(done, deadline);
      const result = wound !== null && 'value' in wound ? wound.value : null;
      return { kind: 'interrupted', result, message: first.message };
    }
    stop.abort();
    if ('error' in first) throw first.error;
    return { kind: 'finished', result: first.value };
  }
}

/**
 * An agent's task with the developer able to step in. `turn(turn)` runs one turn — the task itself (`task`, then
 * `instruction` or `continue`), which must end with the agent's answer, or a reply in the dialog (`dialog`) — and
 * returns how it ended (`watch`). Returns every turn's result; the last one is the task's answer. `signal` stops
 * waiting for the developer (Ctrl-C): the rejection is its reason.
 */
export async function converse<R>(
  prompt: string,
  inbox: Inbox | null,
  turn: (turn: Turn) => Promise<Watched<R>>,
  signal?: AbortSignal,
): Promise<(R | null)[]> {
  const results: (R | null)[] = [];
  let next: Turn = { kind: 'task', prompt };
  for (;;) {
    const watched = await turn(next);
    results.push(watched.result);
    if (watched.kind === 'finished') return results;
    next = await between(watched.message, inbox, turn, results, signal);
  }
}

/**
 * The turn the task goes on with after `first` stopped it: the dialog, until the developer sends the agent back
 * (`continue`), or an instruction (`instruction`). Held by a pause, the agent waits — talking if the developer talks
 * to it — until it is let go; an instruction meanwhile is kept for then.
 */
async function between<R>(
  first: Message,
  inbox: Inbox | null,
  turn: (turn: Turn) => Promise<Watched<R>>,
  results: (R | null)[],
  signal?: AbortSignal,
): Promise<Turn> {
  const kept: string[] = [];
  let paused = false;
  let current = first;
  for (;;) {
    if (current.kind === 'pause') {
      paused = true;
    } else if (current.kind === 'continue') {
      if (paused) break; // let go (an agent not held has nothing to go on from)
    } else if (current.kind === 'instruction') {
      kept.push(current.text);
      if (!paused) break;
    } else if (!current.text) {
      break; // back to the task
    } else {
      const reply = await turn({ kind: 'dialog', message: current.text });
      results.push(reply.result);
      // the agent answered: the developer's turn
      const again = reply.kind === 'interrupted' ? reply.message : null;
      current = again ?? (inbox ? await inbox.reply(false, signal) : message(''));
      continue;
    }
    current = inbox ? await inbox.reply(paused, signal) : message('');
  }
  return kept.length ? { kind: 'instruction', message: kept.join('\n\n') } : { kind: 'continue' };
}

/**
 * The provider with the developer able to step in: every agent it starts gets an inbox in `hub` under its label
 * while it runs. Its turns are `start()`s of `provider` on one session; the session's result is the last turn's.
 */
export function withInterventions(provider: AgentProvider, hub: Interventions, drain = DRAIN_SECONDS): AgentProvider {
  return { start: (run) => new IntervenedSession(provider, hub, run, drain) };
}

/** One agent call with an inbox open while it runs: its turns go on one session, the developer's messages between. */
class IntervenedSession implements AgentSession {
  readonly events = new EventQueue<AgentEvent>();
  readonly result: Promise<AgentResult>;
  private readonly known = deferred<string>(); // the session's id, from its first turn that tells it
  readonly sessionId = this.known.promise;
  private current: AgentSession | null = null; // the turn going on
  private session: string | null;

  constructor(
    private readonly provider: AgentProvider,
    private readonly hub: Interventions,
    private readonly run: AgentRun,
    private readonly drain: number,
  ) {
    this.session = run.resume;
    this.result = this.work(hub.open(run.label));
    this.result.catch(() => undefined); // the runner awaits it
  }

  async interrupt(): Promise<void> {
    await this.current?.interrupt();
  }

  private async work(inbox: Inbox): Promise<AgentResult> {
    const { run } = this;
    try {
      const turns = await converse<AgentResult>(run.prompt, inbox, (turn) => this.turn(inbox, turn), run.signal);
      const last = turns.at(-1);
      if (last === null || last === undefined) throw new Error(`${run.label}: no answer after the developer's message`);
      return last;
    } finally {
      this.hub.close(run.label, inbox);
      this.events.close();
    }
  }

  /** One `start()` of the provider on the session: its events passed on, a message in the inbox interrupts it. */
  private async turn(inbox: Inbox, turn: Turn): Promise<Watched<AgentResult>> {
    const { run, drain } = this;
    const dropped = new AbortController();
    const session = this.provider.start({
      ...run,
      signal: AbortSignal.any([run.signal, dropped.signal]),
      prompt: promptOf(turn),
      turn,
      resume: this.session,
      output: turn.kind === 'dialog' ? null : run.output,
    });
    this.current = session;
    void session.sessionId.then(
      (id) => {
        if (this.current !== session) return;
        this.session = id;
        this.known.resolve(id);
      },
      () => undefined,
    );
    const pump = (async () => {
      for await (const event of session.events) {
        if (this.current !== session) break;
        if (event.kind === 'agent_text' || event.kind === 'agent_tool_call') this.hub.spoke(inbox);
        this.events.push(event);
      }
    })();
    pump.catch(() => undefined);
    let deadline: number | undefined;
    const interrupt = (expires: number) => {
      deadline = expires;
      return session.interrupt();
    };
    try {
      const watched = await watch(session.result, inbox, interrupt, drain);
      if (watched.kind === 'interrupted' && watched.result === null) dropped.abort();
      return watched;
    } finally {
      try {
        // The stream only gets what remains of the interrupt deadline.
        await until(pump, deadline ?? performance.now() + drain * 1000);
      } finally {
        this.current = null;
      }
    }
  }
}

/** `@name text`: who it is to and the text; null — not addressed to anyone. */
export function addressed(text: string): { name: string; body: string } | null {
  if (!text.startsWith('@')) return null;
  const space = text.indexOf(' ');
  return space < 0
    ? { name: text.slice(1), body: '' }
    : { name: text.slice(1, space), body: text.slice(space + 1).trim() };
}

async function until<T>(work: Promise<T>, deadline: number): Promise<T | null> {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return null;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), remaining);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
