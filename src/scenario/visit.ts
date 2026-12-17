/**
 * What musher does of a scenario's RunResponses within a session (`run_session.ts`). A step is visited by the scenario's
 * actions: `Visit.perform` does each on the node's context and its result goes up, until the scenario sends the step's
 * checkpoint — the outcome, its whole new data (opaque: musher stores it and gives it back only on a resume), its key,
 * where the run goes (its status: the next step, or the run done or stopped), whether the step was passed by, what a
 * frontend shows (`checkpointOf`). The flows musher shows come from `describe`
 * (`describedOf`): plain data, no graph — the scenario routes.
 *
 * A result is an action performed: an agent's answer, a command's exit code whatever it is, a git op done. An action
 * that can't be performed — an agent's call (the agent or its schema refused, the agent failed, its answer off the
 * schema), a command that couldn't run or didn't finish, a git op that failed — is a throw that fails the node
 * (resumable), like musher's own trouble and a call off the contract.
 *
 * musher replays no history of actions (its journal, `engine/run_journal.ts`, is the supervisor's reading, never the
 * scenario's): a step that runs again in a new session (after a form, a crash, a failure) starts over from the
 * checkpoint's data, and the node's progress answers again what it kept — agents' answers (a call with none goes on in
 * its session), forms' answers, a commit already made; commands run again, `say` is said again. So a step must be
 * deterministic over its data and results.
 * The worktrees a step makes are the run's record (`WorktreeRecord`), not the scenario's.
 */

import type { MessageInitShape } from '@bufbuild/protobuf';
import { z } from 'zod';
import { errorMessage } from '../core/errors.ts';
import {
  LoopProgress,
  type Ending,
  type Stage as FlowStage,
  type Limit,
  type NodeMark as NodeMarkName,
  type StageMark as StageMarkName,
} from '../core/events.ts';
import { resolvePath } from '../core/paths.ts';
import { leavingNoFiles } from '../flow/actions/files.ts';
import { commit, push, worktree, type Holder, type Workspace } from '../flow/actions/git.ts';
import type { AgentSpec } from '../flow/agent.ts';
import type {
  Form as FlowForm,
  Block as FormBlock,
  Choice as FormChoice,
  Comment as FormComment,
  Decision as FormDecision,
  Field as FormField,
  FieldType as FormFieldType,
  Level as FormLevel,
} from '../flow/form.ts';
import type { AgentCallKey, AgentReply, CommandResult, NodeContext } from '../flow/node.ts';
import { answerSchema, SchemaRefused, type AnswerSchema } from '../flow/schema.ts';
import { agentOf, AgentRefused } from './agent.ts';
import {
  Comment,
  FieldType,
  Level,
  NodeMark,
  StageMark,
  Status,
  type Action,
  type ActionResultSchema,
  type AgentCall,
  type AskCall,
  type AskResultSchema,
  type Block,
  type Checkpoint,
  type DescribeResponse,
  type ExecCall,
  type GitCall,
  type GitResultSchema,
  type JsonObject,
  type Position as WirePosition,
  type Stage as WireStage,
  type Table as WireTable,
  type Workspace as WireWorkspace,
} from './protocol.ts';
import { ScenarioError } from './session.ts';

/** More actions than this in one visit: a step that never finishes. */
export const MAX_ACTIONS = 1000;

export type Result = MessageInitShape<typeof ActionResultSchema>;
type AskResultInit = MessageInitShape<typeof AskResultSchema>;
type GitDone = NonNullable<MessageInitShape<typeof GitResultSchema>['result']>;

/** An action by its case. */
type Doing = Exclude<Action['action'], { case: undefined }>;

// --- what musher keeps of a checkpoint ------------------------------------------------------------------------------

/** The step at hand as the scenario gave it (`Checkpoint.next`): kept with the checkpoint, given back in `Resume`. */
export const Position = z.object({
  flow: z.string(),
  node: z.string(),
  label: z.string().nullable(), // what a client shows instead of the id (null: the id)
  can_skip: z.boolean(), // the developer may pass it by (Ctrl+S)
});
export type Position = z.output<typeof Position>;

/** A table of the run (the protocol's `Table`): the columns in order, each row's cells by column. */
export interface Table {
  columns: string[];
  rows: string[][];
}

/** What a frontend shows of the run as of a checkpoint (the protocol's `View`): stored with it, read back as it is. */
export interface StoredView {
  stages: FlowStage[]; // in the order a run passes them; none: no stages
  limits: Limit[];
  summary: Table | null; // what the run did (a loop's items); null: none
  workspace: Workspace | null; // where the run works now (null: its repo)
}

/** A checkpoint as the executor commits it: either `next` (the run goes on) or `ending` (it is over). */
export interface Checkpointed {
  outcome: string; // the finished step's ("" at a start): free text for the log
  data: Uint8Array; // the scenario's whole state: opaque
  key: string | null; // the run's alias from now on (null: as it was)
  next: Position | null; // the step at hand; null: the run is over…
  ending: Ending | null; // …this way
  skipped: boolean; // the step was passed by: it did no work
  view: StoredView;
}

/** How a checkpoint of each status leaves the run (null: it goes on). */
const ENDINGS: Partial<Record<Status, Ending | null>> = {
  [Status.NEXT]: null,
  [Status.DONE]: 'done',
  [Status.STOPPED]: 'stopped',
};

/**
 * Why the checkpoint is off the contract (its status unspecified or unknown, `next` set without STATUS_NEXT or unset
 * with it), or null.
 */
export function checkpointProblem(checkpoint: Checkpoint): string | null {
  const { status, next } = checkpoint;
  const ending = ENDINGS[status];
  if (ending === undefined)
    return status === Status.UNSPECIFIED
      ? 'a checkpoint without a status'
      : `a checkpoint of an unknown status ${status}`;
  if (ending === null && next === undefined) return 'a checkpoint of STATUS_NEXT without next';
  if (ending !== null && next !== undefined) return `a checkpoint of STATUS_${Status[status]} with next`;
  return null;
}

/**
 * A checkpoint as the executor commits it: the position and the view as plain data. One off the contract
 * (`checkpointProblem`) is a `ScenarioError`.
 */
export function checkpointOf(checkpoint: Checkpoint): Checkpointed {
  const problem = checkpointProblem(checkpoint);
  if (problem !== null) throw new ScenarioError(`scenario run: ${problem}`);
  const { next } = checkpoint;
  return {
    outcome: checkpoint.outcome,
    data: checkpoint.data,
    key: checkpoint.key ?? null,
    next: next === undefined ? null : positionOf(next),
    ending: ENDINGS[checkpoint.status] ?? null,
    skipped: checkpoint.skipped,
    view: viewOf(checkpoint),
  };
}

function positionOf(p: WirePosition): Position {
  return { flow: p.flow, node: p.node, label: p.label ?? null, can_skip: p.canSkip };
}

/** The kept position as `Resume`'s. */
export function wirePosition(p: Position) {
  return { flow: p.flow, node: p.node, label: p.label ?? undefined, canSkip: p.can_skip };
}

function viewOf(checkpoint: Checkpoint): StoredView {
  const view = checkpoint.view;
  return {
    stages: (view?.stages ?? []).map(stageOf),
    limits: (view?.limits ?? []).map((l) => ({ node: l.node, outcome: l.outcome, taken: l.taken, max: l.max })),
    summary: view?.summary === undefined ? null : tableOf(view.summary),
    workspace: view?.workspace === undefined ? null : workspaceOf(view.workspace),
  };
}

function workspaceOf(w: WireWorkspace): Workspace {
  return { repo: w.repo, name: w.name, branch: w.branch, workdir: w.workdir, base_commit: w.baseCommit };
}

/** The protocol's stage as plain data, its marks by their full names (the generated enums drop the prefix). */
function stageOf(s: WireStage): FlowStage {
  return {
    name: s.name,
    mark: `STAGE_MARK_${StageMark[s.mark] ?? 'UNSPECIFIED'}` as StageMarkName,
    nodes: s.nodes.map((n) => ({ id: n.id, mark: `NODE_MARK_${NodeMark[n.mark] ?? 'UNSPECIFIED'}` as NodeMarkName })),
  };
}

/** The protocol's table as plain data: a row's missing cells are empty, its cells past the columns dropped. */
function tableOf(t: WireTable): Table {
  const columns = [...t.columns];
  return { columns, rows: t.rows.map((row) => columns.map((_, i) => row.cells[i] ?? '')) };
}

// --- what `describe` says ------------------------------------------------------------------------------------------

/** A node as musher shows it. */
interface NodeInfo {
  id: string;
  label: string | null;
  routes: string[]; // the scenario's own wording, a line per route: printed as is
}

export interface FlowInfo {
  name: string;
  start: string;
  nodes: NodeInfo[];
}

/** A scenario's flows by name, and the default one. */
export interface Described {
  default: string;
  flows: Readonly<Record<string, FlowInfo>>;
}

/** `describe`'s answer as plain data; a default flow that isn't among the flows is refused. */
export function describedOf(response: DescribeResponse): Described {
  const flows: Record<string, FlowInfo> = {};
  for (const flow of response.flows) {
    flows[flow.name] = {
      name: flow.name,
      start: flow.start,
      nodes: flow.nodes.map((n) => ({
        id: n.id,
        label: n.label ?? null,
        routes: [...n.routes],
      })),
    };
  }
  if (!(response.defaultFlow in flows)) {
    const listed = Object.keys(flows).join(', ') || 'none';
    throw new ScenarioError(
      `describe: the default flow ${JSON.stringify(response.defaultFlow)} is not among ${listed}`,
    );
  }
  return { default: response.defaultFlow, flows };
}

// --- a visit --------------------------------------------------------------------------------------------------------

const Attempt = z.object({
  attempt: z.number().int(),
  last: z.object({ exit_code: z.number() }).nullable(),
});

/**
 * The run's worktrees: the ones it made so far (reused by a `worktree` action), where a new one is recorded, and which
 * other run holds a worktree (a `reuse` takes over only one no live run drives).
 */
interface WorktreeRecord {
  list(): readonly Workspace[];
  add(made: Workspace): void;
  held: Holder;
}

/** One visit of a step: the actions done on its context, the commands it ran counted. */
export class Visit {
  private execs = 0;
  private readonly ordinals = new Map<string, number>();

  constructor(
    private readonly ctx: NodeContext,
    private readonly worktrees: WorktreeRecord,
  ) {}

  async perform(next: Doing): Promise<Result> {
    const { ctx } = this;
    switch (next.case) {
      case 'agents': {
        const calls = next.value.calls.map(checked).map((call) => {
          const ordinal = (this.ordinals.get(call.label) ?? 0) + 1;
          this.ordinals.set(call.label, ordinal);
          return { ...call, ordinal };
        });
        const replies: AgentReply<unknown>[] = [];
        if (next.value.sequential) for (const call of calls) replies.push(await this.agent(call));
        else replies.push(...(await all(this.parallel(calls), ctx.signal)));
        return { result: { case: 'agents', value: { results: replies.map(agentResult) } } };
      }
      case 'exec': {
        const done = await this.exec(next.value);
        return { result: { case: 'exec', value: { output: done.output, exitCode: done.exit_code } } };
      }
      case 'ask': {
        return { result: { case: 'ask', value: askResult(await ctx.ask(formOf(next.value))) } };
      }
      case 'git':
        return { result: { case: 'git', value: { result: await this.git(next.value) } } };
      case 'say': {
        const { text, level, loop, markdown } = next.value;
        ctx.say(text, { level: LEVELS[level] ?? 'info', markdown });
        if (loop !== undefined) ctx.emit(new LoopProgress(ctx.node, loop.index, loop.total, loop.item));
        return { result: { case: 'say', value: {} } };
      }
    }
  }

  /**
   * A `git` op, in `cwd` (default: the run's repo; a worktree's: the repo it branches from). One that fails (a
   * `GitError`) throws: the node fails.
   */
  private async git(call: GitCall): Promise<GitDone> {
    const { ctx } = this;
    const { op } = call;
    const cwd = call.cwd ?? ctx.workdir;
    switch (op.case) {
      case 'worktree': {
        const { name, branch, base, reuse } = op.value;
        const target = { repo: cwd, name, branch, base, reuse };
        const made = await worktree(target, this.worktrees.list(), this.worktrees.held, ctx);
        this.worktrees.add(made);
        return { case: 'worktree', value: wireWorkspace(made) };
      }
      case 'commit':
        return { case: 'commit', value: await commit({ message: op.value.message, cwd }, ctx) };
      case 'push':
        return { case: 'push', value: await push({ branch: op.value.branch, cwd }, ctx) };
      case 'revision':
        return { case: 'revision', value: { tree: await ctx.revision(cwd) } };
      case undefined:
        throw new ScenarioError('scenario run: a git action without an op');
    }
  }

  /** A cleanup compares two snapshots. No overlapping call may run between them, even on failure. */
  private parallel(calls: readonly Numbered[]): Promise<AgentReply<unknown>>[] {
    if (!calls.some((call) => call.leavesNoFiles)) return calls.map((call) => this.agent(call));
    // Be conservative on case-insensitive checkouts, including the default macOS volume.
    const roots = calls.map((call) =>
      resolvePath(call.cwd ?? this.ctx.workdir)
        .normalize()
        .toLowerCase(),
    );
    const work: Promise<AgentReply<unknown>>[] = [];
    for (const [i, call] of calls.entries()) {
      const earlier = work.filter(
        (_, j) => (calls[j]!.leavesNoFiles || call.leavesNoFiles) && overlap(roots[i]!, roots[j]!),
      );
      const unorderedLegacy = calls.some(
        (other) => other !== call && other.label === call.label && (other.leavesNoFiles || call.leavesNoFiles),
      );
      const start = () => {
        this.ctx.signal.throwIfAborted();
        return this.agent(call, unorderedLegacy);
      };
      work.push(Promise.allSettled(earlier).then(start));
    }
    return work;
  }

  private agent(call: Numbered, unorderedLegacy = false): Promise<AgentReply<unknown>> {
    const { ctx } = this;
    const cwd = call.cwd ?? ctx.workdir;
    const work = () =>
      ctx.agent({
        agent: call.spec,
        prompt: call.prompt,
        output: call.output,
        ordinal: call.ordinal,
        unorderedLegacy,
        scenarioPresentation: call.scenarioPresentation,
        resume: call.resume ?? null,
        resumePrompt: call.resume !== undefined ? call.resumePrompt : undefined,
        label: call.label,
        cwd,
      });
    return call.leavesNoFiles ? leavingNoFiles(cwd, call.label, ctx, work) : work();
  }

  /**
   * The visit's n-th command, its attempt counted in the node's progress: when the node runs again and the last
   * attempt exited non-zero or didn't finish (cut off, or it couldn't run: the node failed), the log says which attempt
   * this is.
   */
  private async exec(call: ExecCall): Promise<CommandResult> {
    const { ctx } = this;
    const key = `exec:${++this.execs}`;
    const before = ctx.progress.get(key, Attempt);
    const attempt = (before?.attempt ?? 0) + 1;
    if (before !== undefined && (before.last === null || before.last.exit_code !== 0)) {
      const last = before.last;
      const how = last === null ? 'прошлая не завершилась' : `прошлая: код выхода ${last.exit_code}`;
      ctx.say(`попытка ${attempt} (${how})`, { level: 'warning' });
    }
    ctx.progress.set(key, { attempt, last: null });
    const result = await ctx.exec(call.argv, {
      cwd: call.cwd,
      env: call.env,
      timeout: call.timeout,
      inDryRun: call.inDryRun,
      quietOutput: call.quietOutput,
    });
    const last = { exit_code: result.exit_code };
    ctx.progress.set(key, { attempt, last });
    return result;
  }
}

function overlap(a: string, b: string): boolean {
  return a === b || a.startsWith(b === '/' ? '/' : b + '/') || b.startsWith(a === '/' ? '/' : a + '/');
}

type Checked = AgentCall & { spec: AgentSpec; output: AnswerSchema };
type Numbered = Checked & AgentCallKey;

/**
 * A call musher can make — the agent sent, one musher runs (`agentOf`), the answer's schema in the strict form musher
 * takes, a label to keep its answer by — or the node fails before any starts.
 */
function checked(call: AgentCall): Checked {
  const { agent, outputSchema } = call;
  if (agent === undefined) throw new Error(`agent call ${JSON.stringify(call.label)}: no agent`);
  if (!call.label) throw new Error(`agent call of ${JSON.stringify(agent.name)}: no label`);
  if (outputSchema === undefined) throw new Error(`agent call ${JSON.stringify(call.label)}: no output_schema`);
  try {
    const output = answerSchema(outputSchema);
    return { ...call, spec: agentOf(agent), output };
  } catch (error) {
    if (error instanceof SchemaRefused || error instanceof AgentRefused)
      throw new Error(`${call.label}: ${error.message}`, { cause: error });
    throw error;
  }
}

/** A call's `AgentResult`: its answer (an object, checked against the call's schema already) and the session's handle. */
function agentResult(reply: AgentReply<unknown>) {
  return { answer: reply.value as JsonObject, session: reply.sessionId ?? undefined };
}

function wireWorkspace(w: Workspace) {
  return { repo: w.repo, name: w.name, branch: w.branch, workdir: w.workdir, baseCommit: w.base_commit };
}

// --- forms ----------------------------------------------------------------------------------------------------------

const LEVELS: Partial<Record<Level, FormLevel>> = { [Level.WARNING]: 'warning', [Level.DANGER]: 'danger' };
const COMMENTS: Partial<Record<Comment, FormComment>> = {
  [Comment.OPTIONAL]: 'optional',
  [Comment.REQUIRED]: 'required',
};
const FIELD_TYPES: Partial<Record<FieldType, FormFieldType>> = {
  [FieldType.MULTILINE]: 'multiline',
  [FieldType.CONFIRM]: 'confirm',
};

/** The protocol's form as musher's own (`flow/form.ts`). */
function formOf(form: AskCall): FlowForm {
  return {
    title: form.title,
    blocks: form.blocks.map(blockOf),
    questions: form.questions.map((q) => ({
      question: q.question,
      options: q.options,
      recommended: q.recommended,
      ...(q.why !== undefined && { why: q.why }),
    })),
    fields: form.fields.map((f): FormField => ({
      name: f.name,
      label: f.label || f.name,
      type: FIELD_TYPES[f.type] ?? 'text',
      default: f.default ?? null,
      after: f.after,
    })),
    choices: form.choices.map((c): FormChoice => ({
      name: c.name,
      label: c.label || c.name,
      comment: COMMENTS[c.comment] ?? 'none',
      level: LEVELS[c.level] ?? 'info',
    })),
    default: form.default ?? null,
  };
}

function blockOf(b: Block): FormBlock {
  return {
    title: b.title ?? null,
    level: LEVELS[b.level] ?? 'info',
    text: b.text,
    markdown: b.markdown,
    collapsed: b.collapsed,
  };
}

/** The decision as the protocol's `AskResult`: one field set per answer, each value by its field's type (checked by `decide`). */
function askResult(d: FormDecision): AskResultInit {
  const values: NonNullable<AskResultInit['values']> = {};
  for (const [name, v] of Object.entries(d.values))
    values[name] = typeof v === 'boolean' ? { confirm: v } : { text: v };
  return {
    choice: d.choice ?? undefined,
    comment: d.comment ?? undefined,
    answers: d.answers.map((a) => ('option' in a ? { option: a.option } : { text: a.text })),
    values,
  };
}

/**
 * Settles every promise, then throws the first failure — its message naming the others' when there are several:
 * finished work is kept (in progress) for a re-run. Stopped (`signal` aborted): the first failure as it is.
 */
async function all<T>(work: readonly Promise<T>[], signal: AbortSignal): Promise<T[]> {
  const settled = await Promise.allSettled(work);
  const failures = settled.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
  const [first, ...others] = failures;
  if (first === undefined) return settled.map((r) => (r as PromiseFulfilledResult<T>).value);
  if (signal.aborted || others.length === 0) throw first;
  const also = others.map((error) => errorMessage(error)).join('; ');
  throw new Error(`${errorMessage(first)} (also failed: ${also})`, { cause: first });
}
