/**
 * What a run tells its clients while it goes: nodes starting and finishing, agents working, commands, lines for
 * the log, and how a `start`/`resume` ended (`Waiting`, `Done`, `Failed`, `Interrupted`) — every way out of the
 * executor emits exactly one of these last.
 *
 * Every event is a small class with a `kind` literal: clients `switch (event.kind)` (or use `instanceof`), and
 * `JSON.stringify(event)` is the persisted / `--jsonl` payload — so the fields are data and stay snake_case. What a
 * client of the engine gets is stamped besides (`RunEvent`): the run and the event's number in its start/resume.
 */

import type { FormRequest } from './form.ts';

/**
 * How a run is over (the protocol's checkpoint `status`): `done` — its work is finished; `stopped` — the developer
 * stopped it (a gate's abort, a rejected plan).
 */
export type Ending = 'done' | 'stopped';

/** A run that is over: how, and the step whose checkpoint ended it. */
export interface RunEnding {
  result: Ending;
  node: string;
}

/** A limited route (`node`'s `outcome`) taken since its reset. */
export interface Limit {
  node: string;
  outcome: string;
  taken: number;
  max: number;
}

/** Where a stage of the run is: behind, behind with none of its steps run (passed by), current, ahead. */
export type StageMark =
  'STAGE_MARK_UNSPECIFIED' | 'STAGE_MARK_BEHIND' | 'STAGE_MARK_PASSED_BY' | 'STAGE_MARK_CURRENT' | 'STAGE_MARK_AHEAD';

/** Where a step of the current stage is: done, where the run is, ahead, passed by. */
export type NodeMark =
  'NODE_MARK_UNSPECIFIED' | 'NODE_MARK_DONE' | 'NODE_MARK_CURRENT' | 'NODE_MARK_AHEAD' | 'NODE_MARK_SKIPPED';

export interface StageNode {
  id: string;
  mark: NodeMark;
}

/** A stage of the run as the scenario marks it for a checkpoint (the protocol's `Stage`, its marks by name). */
export interface Stage {
  name: string;
  mark: StageMark;
  nodes: StageNode[];
}

/** A step begins: `label` is what a client shows for it instead of the id (null: the id). */
export class NodeStarted {
  readonly kind = 'node_started';
  constructor(
    readonly node: string,
    readonly label: string | null = null,
  ) {}
}

/** The node a run is at when it is over: a checkpoint's `node`, `NodeFinished.goto`. */
export const END = 'end';

export class NodeFinished {
  readonly kind = 'node_finished';
  constructor(
    readonly node: string,
    readonly seconds: number,
    readonly outcome: string, // what the node came to, as the scenario words it (free text for the log)
    readonly goto: string, // where the run goes next (`END` when it is over)
    readonly limits: readonly Limit[] = [], // how close the run is to a limit of its routes
    readonly stages: readonly Stage[] = [], // the run's stages now, in the order a run passes them (none: no stages)
    readonly skipped: boolean = false, // passed by (--skip, the scenario's own predicate, Ctrl+S): it did no work
  ) {}
}

/** A loop node moved on to its next item (`index` from 1) or finished (`index` > `total`). */
export class LoopProgress {
  readonly kind = 'loop_progress';
  constructor(
    readonly node: string,
    readonly index: number,
    readonly total: number,
    readonly item: string,
  ) {}
}

/** Where a loop node is: its `LoopProgress` without the kind. */
export type LoopPosition = Pick<LoopProgress, 'node' | 'index' | 'total' | 'item'>;

/** A scenario command starts through the run's sbx sandbox (`ctx.exec`). */
export class CommandStarted {
  readonly kind = 'command_started';
  constructor(
    readonly node: string,
    readonly command: string,
    readonly dry_run: boolean,
  ) {}
}

/** One ANSI-free line of a running command, without its newline (including its final unterminated line). */
export class CommandOutput {
  readonly kind = 'command_output';
  constructor(
    readonly node: string,
    readonly stream: 'stdout' | 'stderr',
    readonly text: string,
  ) {}
}

export class CommandFinished {
  readonly kind = 'command_finished';
  constructor(
    readonly node: string,
    readonly command: string,
    readonly exit_code: number,
    readonly seconds: number,
  ) {}
}

/** `agent`: the call's label in the log; `name`: the agent's own (`Agent.name`). */
export class AgentStarted {
  readonly kind = 'agent_started';
  constructor(
    readonly agent: string,
    readonly name: string = agent,
  ) {}
}

/**
 * A dry run's agent call as the agent would get it: the prompt rendered, and the one sent instead when its session
 * continues (null: none). Only in a dry run (`--jsonl` shows it; a scenario's tests read its prompts there).
 */
export class AgentPrompt {
  readonly kind = 'agent_prompt';
  constructor(
    readonly agent: string, // the call's label
    readonly name: string, // the agent's own
    readonly node: string,
    readonly prompt: string,
    readonly resume_prompt: string | null,
  ) {}
}

/** The model the runtime actually runs the agent on (not the yaml's alias) and its effort; again on a fallback. */
export class AgentModel {
  readonly kind = 'agent_model';
  constructor(
    readonly agent: string,
    readonly model: string,
    readonly effort: string = '',
  ) {}
}

export class AgentThinking {
  readonly kind = 'agent_thinking';
  constructor(
    readonly agent: string,
    readonly text: string,
  ) {}
}

export class AgentText {
  readonly kind = 'agent_text';
  declare readonly audience?: 'human' | 'scenario';
  constructor(
    readonly agent: string,
    readonly text: string,
    audience: 'human' | 'scenario' = 'human',
  ) {
    if (audience === 'scenario') this.audience = audience;
  }
}

export class AgentToolCall {
  readonly kind = 'agent_tool_call';
  constructor(
    readonly agent: string,
    readonly tool: string,
    readonly detail: string,
  ) {}
}

/** A tool call the runtime refused (`denied`: permissions / tool not granted) or that returned an error. */
export class AgentToolFailed {
  readonly kind = 'agent_tool_failed';
  constructor(
    readonly agent: string,
    readonly tool: string,
    readonly reason: string,
    readonly denied: boolean,
  ) {}
}

export class AgentFinished {
  readonly kind = 'agent_finished';
  constructor(
    readonly agent: string,
    readonly seconds: number,
    readonly turns: number,
    readonly cost_usd: number | null,
    readonly is_error: boolean,
  ) {}
}

/** A line of the run's log, under `source` (a node, `git`, an agent). */
export class Info {
  readonly kind = 'info';
  declare readonly markdown?: boolean;
  constructor(
    readonly source: string,
    readonly text: string,
    readonly warning: boolean = false,
    markdown = false,
  ) {
    if (markdown) this.markdown = true;
  }
}

/** A start or resume begins: `dry_run` — the engine's mode (`--dry-run`: canned agents), which a run keeps. */
export class RunStarted {
  readonly kind = 'run_started';
  constructor(
    readonly run: string,
    readonly flow: string,
    readonly resumed: boolean,
    readonly stages: readonly Stage[] = [], // the run's stages as of its last checkpoint (none: no stages)
    readonly dry_run: boolean = false,
  ) {}
}

/** The run stopped on a form: `resume(run, answer)` goes on. */
export class Waiting {
  readonly kind = 'waiting';
  constructor(
    readonly run: string,
    readonly node: string,
    readonly form: FormRequest,
  ) {}
}

/** The run is over: its work finished (`done`), or the developer stopped it at `node` (`stopped`). */
export class Done {
  readonly kind = 'done';
  constructor(
    readonly run: string,
    readonly ending: Ending,
    readonly node: string, // the step whose checkpoint ended the run
  ) {}
}

/** The run stopped: a node failed with no route for it, or broke. `resume` runs the node again. */
export class Failed {
  readonly kind = 'failed';
  constructor(
    readonly run: string,
    readonly node: string,
    readonly error: string,
  ) {}
}

/** The run stopped on the session's signal (Ctrl-C): `resume` runs the node at `node` again. */
export class Interrupted {
  readonly kind = 'interrupted';
  constructor(
    readonly run: string,
    readonly node: string,
  ) {}
}

/**
 * Who of the agents at work (their labels, in the order they started) waits for the developer's reply in a dialog —
 * what a client's input line follows. Given when either changes.
 */
export class DialogChanged {
  readonly kind = 'dialog_changed';
  constructor(
    readonly running: readonly string[],
    readonly waiting: readonly string[],
  ) {}
}

/** A message of the developer as the engine delivered it: to agents (their labels) or to the supervisor (`via`). */
export class DeveloperMessage {
  readonly kind = 'developer_message';
  constructor(
    readonly to: readonly string[],
    readonly text: string, // "" — back to the task
    readonly via: 'direct' | 'supervisor',
  ) {}
}

/**
 * The developer paused the run (Esc): its agents' turns are stopped (what a turn had not said yet is lost; the agent
 * goes on in its session later), no node or action starts until `Unpaused`. `node`: the latest node that started.
 */
export class Paused {
  readonly kind = 'paused';
  constructor(readonly node: string | null) {}
}

/** The developer let the paused run go on. */
export class Unpaused {
  readonly kind = 'unpaused';
  constructor(readonly node: string | null) {}
}

/** What an agent session streams; the runner passes them on as they come. */
export type AgentEvent =
  AgentStarted | AgentModel | AgentThinking | AgentText | AgentToolCall | AgentToolFailed | AgentFinished;

export type FlowEvent =
  | AgentPrompt
  | NodeStarted
  | NodeFinished
  | LoopProgress
  | CommandStarted
  | CommandOutput
  | CommandFinished
  | AgentEvent
  | Info
  | DialogChanged
  | DeveloperMessage
  | Paused
  | Unpaused
  | RunStarted
  | Waiting
  | Done
  | Failed
  | Interrupted;

export type EventSink = (event: FlowEvent) => void;

export function nullSink(): void {}

/** Whose an event is: the run, and the event's number in the start/resume that emitted it (from 1). */
export interface Stamp {
  run: string;
  seq: number;
}

/** An event as the engine gives it to its clients (`Engine.subscribe`, `start`/`resume`): stamped. */
export type RunEvent = FlowEvent & Stamp;

/** The event with its stamp as two more fields (not an envelope): a copy of the same class, the original untouched. */
export function stamp<E extends FlowEvent>(event: E, run: string, seq: number): E & Stamp {
  return Object.assign(Object.create(Object.getPrototypeOf(event) as object) as E, event, { run, seq });
}
