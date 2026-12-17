/**
 * A scenario in-process for musher's tests: the service's server side without a process (a `ScenarioPeer`). It routes
 * its flows itself, as a scenario does (`routes.ts`, `transition.ts`): `describe` lists the nodes with their routes
 * worded; `run` is a session — `Open` starts a run (its first checkpoint) or resumes it from a checkpoint's data, then
 * each step's actions go down and their results (and remarks) come up, until the step's checkpoint goes down and the
 * fake goes on to the next step by itself. The data is the fake's own: `{state, cursor}` as UTF-8 JSON (`stateOf`
 * reads the state back); the cursor holds the counters, the return stack, the graph's hash and what the stages need.
 *
 * A node is a handler replayed from the step's results, kept in memory for the session — `s.do(action)` gives the k-th
 * result, or stops the handler and sends the action when there is none yet — which is the determinism musher relies
 * on when a step runs again in a new session. Every RunRequest and RunResponse goes through the binary codec of the generated
 * messages, as on the wire; the handlers see and write them in the ProtoJSON form (snake_case, a `oneof` as its one
 * field, enums by name, bytes as base64) to stay short. The sessions are recorded (`sessions`).
 */

import { createHash } from 'node:crypto';
import { create, fromBinary, fromJson, toBinary, toJson, type JsonValue } from '@bufbuild/protobuf';
import { Code } from '@connectrpc/connect';
import { deferred } from '../src/core/queue.ts';
import type { ExecutorOptions } from '../src/engine/executor.ts';
import { ScenarioClosed, ScenarioRpcError } from '../src/scenario/client.ts';
import {
  ErrorReason,
  reasonName,
  RunRequestSchema,
  RunResponseSchema,
  ScenarioService,
  type DescribeResponse,
  type RunRequestInit,
  type RunResponse,
} from '../src/scenario/protocol.ts';
import { ScenarioSession, type ScenarioPeer } from '../src/scenario/session.ts';
import { describedOf, type Described } from '../src/scenario/visit.ts';
import { NO_ROUTES, nodeRouting, routeFor, routeLines, type NodeRouting, type Route, type Routing } from './routes.ts';
import { toy, type ToyOptions } from './toy.ts';
import { limitsOf, next, type Cursor } from './transition.ts';

type Json = Record<string, unknown>;

/** The run's request and repo, as every Open gives them. */
export interface Input {
  request: string;
  repo: string;
}

/** What a step's handler works with: its state, the run's input, the actions by their case (`{exec: {...}}`). */
export interface Step {
  readonly state: Json;
  readonly input: Input;
  /** The action's result (the ActionResult in ProtoJSON: `{exec: {output, exit_code}}`), or the action is sent. */
  do(action: Json): Json;
}

/** What a step comes to: its outcome and its whole new state (`error`: why, with "failed"). */
export interface Finish {
  outcome: string;
  state: Json;
  error?: string;
}

export interface FakeNode {
  label?: string;
  outcomes: string[];
  restart?: boolean;
  routes: NodeRouting;
  /** The node's own predicate: true — passed by (`skipped`) before it runs. */
  skip?(state: Json, input: Input): boolean;
  /** Its end; a throw is the step's failure (ERROR_REASON_NODE_FAILED with the message). */
  step(s: Step): Finish;
}

export interface FakeFlow {
  start: string;
  nodes: Record<string, FakeNode>;
  stages?: { name: string; nodes: string[] }[];
  init?(input: Input): Json;
  /** The view's summary of the state (`Table` as ProtoJSON: `{columns, rows: [{cells}]}`). */
  summary?(state: Json): Json | undefined;
}

/** One session as the fake saw it: the Open, every RunRequest after it, each action and checkpoint, whether musher closed its side. */
interface FakeSessionLog {
  open: Json;
  ups: Json[];
  downs: Json[];
  ended: boolean;
}

/** Thrown by `Step.do` when the action has no result yet. */
class Yield {
  constructor(readonly action: Json) {}
}

/** A request that is wrong: an INVALID_ARGUMENT status with its reason. */
class Refusal extends Error {
  constructor(
    readonly reason: ErrorReason,
    message: string,
    readonly metadata: Record<string, string> = {},
  ) {
    super(message);
  }
}

/** The ProtoJSON form the handlers read: every field, defaults too. */
const JSON_FORM = { useProtoFieldName: true, alwaysEmitImplicit: true } as const;

/** The fake's cursor: the walker's, the graph it was made on, what the stages need. */
interface FakeCursor extends Cursor {
  graph: string;
  here: string | null; // the last step at hand that is in a stage
  reached: string[]; // stages a step of which ran
  skipped: string[]; // steps passed by
}

/** What the fake keeps of a run: its `Checkpoint.data`. */
interface FakeData {
  state: Json;
  cursor: FakeCursor;
}

/** The session's whereabouts: the flow, its routing with the run's `--route`, the run's input. */
interface Run {
  name: string;
  flow: FakeFlow;
  routing: Routing;
  input: Input;
  skip: readonly string[];
}

export class FakeScenario implements ScenarioPeer {
  readonly sessions: FakeSessionLog[] = [];
  describes = 0;
  alive = true;
  closed = false;
  runtime: () => { env?: Record<string, string>; secret?: Record<string, string> } = () => ({});
  /** Awaited before every action or checkpoint (the scenario's turn): a test holds the turn, or acts during it. */
  beforeDown?: (down: Json) => Promise<void> | void;
  /** Every action or checkpoint as it goes, in ProtoJSON: a test makes one off the contract. */
  tamper?: (down: Json) => Json;
  private gone = deferred<never>();

  constructor(
    readonly flows: Record<string, FakeFlow>,
    readonly defaultFlow = Object.keys(flows)[0] ?? '',
  ) {}

  /** Every RunRequest after the Opens, of every session, in order. */
  get ups(): Json[] {
    return this.sessions.flatMap((s) => s.ups);
  }

  /** A fresh process: what a stopped one couldn't do, the next one does. */
  async open(): Promise<void> {
    if (this.alive) return;
    this.alive = true;
    this.gone = deferred<never>();
  }

  async describe(_timeoutMs: number): Promise<DescribeResponse> {
    const output = ScenarioService.method.describe.output;
    this.describes++;
    return fromBinary(output, toBinary(output, fromJson(output, this.described() as JsonValue)));
  }

  run(requests: AsyncIterable<RunRequestInit>, signal: AbortSignal): AsyncIterable<RunResponse> {
    return { [Symbol.asyncIterator]: () => this.stream(requests, signal) };
  }

  /** The process stopped (a turn past its time): the session going on fails with `why`. */
  stop(why: string): void {
    if (!this.alive) return;
    this.alive = false;
    this.gone.reject(new ScenarioClosed(why));
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  private described(): Json {
    const flows = Object.entries(this.flows).map(([name, flow]) => ({
      name,
      start: flow.start,
      nodes: Object.entries(flow.nodes).map(([id, n]) => ({
        id,
        ...(n.label !== undefined && { label: n.label }),
        routes: routeLines(n.routes),
      })),
    }));
    return { default_flow: this.defaultFlow, flows };
  }

  /** The session on the wire: the RunRequests decoded as they come, the RunResponses encoded; a failure as the scenario's status. */
  private async *stream(
    requests: AsyncIterable<RunRequestInit>,
    signal: AbortSignal,
  ): AsyncGenerator<RunResponse, void, undefined> {
    const source = requests[Symbol.asyncIterator]();
    const gone = this.gone.promise;
    const stopped = new Promise<never>((_, reject) => {
      const cancel = () => reject(new Error('cancelled'));
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
    });
    stopped.catch(() => undefined);
    const log: FakeSessionLog = { open: {}, ups: [], downs: [], ended: false };
    const read = async (): Promise<Json | null> => {
      const got = await Promise.race([source.next(), gone, stopped]);
      if (got.done) {
        log.ended = true;
        return null;
      }
      const up = fromBinary(RunRequestSchema, toBinary(RunRequestSchema, create(RunRequestSchema, got.value)));
      return toJson(RunRequestSchema, up, JSON_FORM) as Json;
    };
    const at = { flow: '', node: '' }; // the step at hand, for a failure's metadata
    const downs = this.session(read, log, at);
    try {
      for (;;) {
        const got = await Promise.race([downs.next(), gone, stopped]);
        if (got.done) return;
        let down = got.value;
        if (down.runtime === undefined) {
          await Promise.race([this.beforeDown?.(down), gone, stopped]);
          down = this.tamper?.(down) ?? down;
          log.downs.push(down);
        }
        const plain = JSON.parse(JSON.stringify(down)) as JsonValue; // undefined fields left out
        yield fromBinary(RunResponseSchema, toBinary(RunResponseSchema, fromJson(RunResponseSchema, plain)));
      }
    } catch (error) {
      if (error instanceof ScenarioClosed || signal.aborted) throw error;
      if (error instanceof Refusal)
        throw new ScenarioRpcError(
          'run',
          Code.InvalidArgument,
          reasonName(error.reason),
          error.metadata,
          error.message,
        );
      const message = error instanceof Error ? error.message : String(error);
      throw new ScenarioRpcError('run', Code.Internal, reasonName(ErrorReason.NODE_FAILED), at, message);
    }
  }

  /** Open, then the steps one after another until the run is over or musher closes its side. */
  private async *session(
    read: () => Promise<Json | null>,
    log: FakeSessionLog,
    at: { flow: string; node: string },
  ): AsyncGenerator<Json, void, undefined> {
    const first = await read();
    if (first === null) return;
    if (first.open === undefined) throw new Refusal(ErrorReason.INVALID_REQUEST, "the first up message isn't open");
    const open = first.open as Json;
    log.open = open;
    this.sessions.push(log);
    const input = open.input as Input;
    const resume = open.resume as { position: Json; data: string } | undefined;
    const name = String(
      (resume?.position.flow as string | undefined) ?? (open.flow as string | undefined) ?? this.defaultFlow,
    );
    const flow = this.flows[name];
    if (flow === undefined) throw new Refusal(ErrorReason.UNKNOWN_FLOW, `no flow ${name}`, { flow: name });
    at.flow = name;
    const routing = routingWith(name, flow, open.routes as string[]);
    const run: Run = { name, flow, routing, input, skip: open.skip as string[] };
    let data: FakeData;
    let node: string;
    if (resume === undefined) {
      for (const id of run.skip) {
        if (flow.nodes[id] === undefined || routeFor(run.routing[id] ?? NO_ROUTES, 'skipped') === null)
          throw new Refusal(ErrorReason.INVALID_SKIP, `--skip ${id}: no node with a route for skipped`, {
            flow: name,
            node: id,
          });
      }
      const cursor = { node: flow.start, counters: {}, stack: [], graph: graph(flow, run.routing), ...FRESH };
      data = { state: flow.init?.(input) ?? {}, cursor: enter(flow, cursor, flow.start) };
      node = flow.start;
    } else {
      node = String(resume.position.node);
      at.node = node;
      if (flow.nodes[node] === undefined)
        throw new Refusal(ErrorReason.UNKNOWN_NODE, `no node ${node}`, { flow: name, node });
      data = decode(resume.data, run, node);
    }
    yield { runtime: this.runtime() };
    if (resume === undefined) yield { checkpoint: checkpoint(run, '', data, node, false) };
    for (;;) {
      at.node = node;
      const step = run.flow.nodes[node] as FakeNode;
      const taken: string[] = []; // the remarks read during this step: its checkpoint takes them
      const end = (outcome: string, state: Json, skipped: boolean, error?: string) =>
        finished(run, data, node, outcome, withRemarks(state, taken), skipped, error, step.restart);
      let done: Finished | null = null;
      if (run.skip.includes(node) || step.skip?.(data.state, run.input)) done = end('skipped', data.state, true);
      const results: Json[] = [];
      while (done === null) {
        const played = replay(step, data.state, run.input, results);
        if (!('action' in played)) {
          const { outcome, state, error } = played;
          if (outcome !== 'failed' && !step.outcomes.includes(outcome))
            throw new Error(`outcome ${JSON.stringify(outcome)} isn't one of ${step.outcomes.join(', ') || 'none'}`);
          done = end(outcome, state, false, error);
          break;
        }
        yield { action: played.action };
        for (;;) {
          const up = await read();
          if (up === null) return; // musher closed its side: the session is over
          log.ups.push(up);
          if (up.remark !== undefined) {
            taken.push(String((up.remark as Json).text));
            continue;
          }
          if (up.result !== undefined) results.push(up.result as Json);
          else if (up.skip_now !== undefined) {
            if (routeFor(run.routing[node] ?? NO_ROUTES, 'skipped') === null)
              throw new Refusal(ErrorReason.INVALID_REQUEST, `${node} can't be passed by`);
            done = end('skipped', data.state, true);
          } else if (up.open !== undefined) throw new Refusal(ErrorReason.INVALID_REQUEST, 'a second open');
          else throw new Refusal(ErrorReason.INVALID_REQUEST, 'an up message without a case');
          break;
        }
      }
      yield done.down;
      if (done.next === null) return;
      data = done.data;
      node = done.next;
    }
  }
}

/** A step's checkpoint and where the run goes from it (null: it is over). */
interface Finished {
  down: Json;
  data: FakeData;
  next: string | null;
}

const FRESH = { here: null, reached: [], skipped: [] };

/** The handler run over the results so far: its next action, or what it came to. */
function replay(node: FakeNode, state: Json, input: Input, results: readonly Json[]): { action: Json } | Finish {
  let k = 0;
  const step: Step = {
    state,
    input,
    do(action) {
      const result = results[k++];
      if (result === undefined) throw new Yield(action);
      return result;
    },
  };
  try {
    return node.step(step);
  } catch (thrown) {
    if (thrown instanceof Yield) return { action: thrown.action };
    throw thrown;
  }
}

/** The state with the remarks a step took: `remarks` grows by them. */
function withRemarks(state: Json, taken: readonly string[]): Json {
  if (!taken.length) return state;
  const remarks = Array.isArray(state.remarks) ? (state.remarks as string[]) : [];
  return { ...state, remarks: [...remarks, ...taken] };
}

/** The step's outcome routed: the checkpoint and where the run goes; the step's failure when nothing routes it. */
function finished(
  run: Run,
  data: FakeData,
  id: string,
  outcome: string,
  state: Json,
  skipped: boolean,
  error?: string,
  restart = false,
): Finished {
  const step = next(run.routing, data.cursor, id, outcome, { restart });
  if (step.kind === 'unrouted') {
    if (outcome === 'failed') throw new Error(`failed${error ? `: ${error}` : ''}`);
    throw new Error(`outcome ${JSON.stringify(outcome)} has no route`);
  }
  const ran = ranOf(run.flow, data.cursor, id, skipped);
  if (step.kind === 'end') {
    const over = { state, cursor: { ...ran, ...step.cursor } };
    const ending = step.outcome === 'done' ? 'STATUS_DONE' : 'STATUS_STOPPED';
    return { down: { checkpoint: checkpoint(run, outcome, over, null, skipped, ending) }, data: over, next: null };
  }
  const moved = { state, cursor: enter(run.flow, { ...ran, ...step.cursor }, step.target) };
  return {
    down: { checkpoint: checkpoint(run, outcome, moved, step.target, skipped) },
    data: moved,
    next: step.target,
  };
}

/** A checkpoint in ProtoJSON: the data, the key and the workspace from the state, the next step or the run's end. */
function checkpoint(run: Run, outcome: string, data: FakeData, node: string | null, skipped: boolean, ending?: string) {
  const { state } = data;
  const workspace = typeof state.workspace === 'object' && state.workspace !== null ? state.workspace : undefined;
  const summary = run.flow.summary?.(state);
  return {
    outcome,
    data: Buffer.from(JSON.stringify(data)).toString('base64'),
    ...(typeof state.key === 'string' && { key: state.key }),
    status: node === null ? ending : 'STATUS_NEXT',
    ...(node !== null && { next: position(run, node) }),
    view: {
      stages: stagesOf(run.flow, data.cursor, node),
      limits: limitsOf(run.routing, data.cursor.counters),
      ...(summary !== undefined && { summary }),
      ...(workspace !== undefined && { workspace }),
    },
    skipped,
  };
}

function position(run: Run, id: string): Json {
  const label = run.flow.nodes[id]?.label;
  const canSkip = routeFor(run.routing[id] ?? NO_ROUTES, 'skipped') !== null;
  return { flow: run.name, node: id, ...(label !== undefined && { label }), can_skip: canSkip };
}

/** A resume's data: the fake's own, made on the flow as it is now (else ERROR_REASON_INVALID_STATE). */
function decode(base64: string, run: Run, node: string): FakeData {
  const where = { flow: run.name, node };
  let data: FakeData;
  try {
    data = JSON.parse(Buffer.from(base64, 'base64').toString('utf8')) as FakeData;
  } catch {
    throw new Refusal(ErrorReason.INVALID_STATE, "the data is not the fake's", where);
  }
  if (data?.cursor?.graph !== graph(run.flow, run.routing))
    throw new Refusal(ErrorReason.INVALID_STATE, `the graph of ${run.name} changed since the run started`, where);
  return data;
}

/** The fake's state in a checkpoint's data (null: none). */
export function stateOf<S = Json>(checkpoint: { data: Uint8Array | null } | undefined): S {
  const data = checkpoint?.data;
  if (data === null || data === undefined) return null as S;
  return (JSON.parse(Buffer.from(data).toString('utf8')) as FakeData).state as S;
}

/** The flow's routing with the run's `--route` over it: only `node:outcome:max=N` (else ERROR_REASON_INVALID_ROUTE). */
function routingWith(name: string, flow: FakeFlow, routes: readonly string[]): Routing {
  const routing: Routing = Object.fromEntries(Object.entries(flow.nodes).map(([id, n]) => [id, n.routes]));
  for (const text of routes) {
    const match = /^([^:]+):([^:]+):max=(\d+)$/.exec(text);
    const [, id = '', outcome = '', max = ''] = match ?? [];
    const current = routing[id];
    const route = current ? routeFor(current, outcome) : null;
    if (current === undefined || route === null)
      throw new Refusal(ErrorReason.INVALID_ROUTE, `--route ${text}: not a route this fake changes`, {
        flow: name,
        route: text,
      });
    routing[id] = { ...current, byOutcome: { ...current.byOutcome, [outcome]: { ...route, max: Number(max) } } };
  }
  return routing;
}

/** The graph's hash: the start and the routes. */
function graph(flow: FakeFlow, routing: Routing): string {
  return createHash('sha256')
    .update(JSON.stringify([flow.start, routing]))
    .digest('hex')
    .slice(0, 16);
}

// --- the stages -----------------------------------------------------------------------------------------------------

interface Place {
  stage: number;
  index: number; // in its stage
  at: number; // on the whole line
}

function places(flow: FakeFlow): Map<string, Place> {
  const out = new Map<string, Place>();
  let at = 0;
  (flow.stages ?? []).forEach((stage, i) =>
    stage.nodes.forEach((node, index) => out.set(node, { stage: i, index, at: at++ })),
  );
  return out;
}

/** What the visit of `id` adds: its stage reached when it ran, the step among the skipped when passed by. */
function ranOf(flow: FakeFlow, cursor: FakeCursor, id: string, skipped: boolean): FakeCursor {
  const stage = places(flow).get(id)?.stage;
  const name = stage === undefined ? null : (flow.stages?.[stage]?.name ?? null);
  if (skipped) return { ...cursor, skipped: [...new Set([...cursor.skipped, id])] };
  return {
    ...cursor,
    reached: name === null ? cursor.reached : [...new Set([...cursor.reached, name])],
    skipped: cursor.skipped.filter((s) => s !== id),
  };
}

/** The run at `id`: back on the line, what is after it is ahead again. */
function enter(flow: FakeFlow, cursor: FakeCursor, id: string): FakeCursor {
  const at = places(flow);
  const place = at.get(id);
  if (place === undefined) return cursor;
  const here = cursor.here === null ? undefined : at.get(cursor.here);
  if (here === undefined || place.at >= here.at) return { ...cursor, here: id };
  const stages = flow.stages ?? [];
  return {
    ...cursor,
    here: id,
    reached: cursor.reached.filter((name) => stages.findIndex((s) => s.name === name) <= place.stage),
    skipped: cursor.skipped.filter((s) => (at.get(s)?.at ?? -1) <= place.at),
  };
}

/** The stages as of the run at `id` (null: the end), their marks by name. */
function stagesOf(flow: FakeFlow, cursor: FakeCursor, id: string | null): Json[] {
  const stages = flow.stages ?? [];
  const at = places(flow);
  const place = id === null ? undefined : at.get(id);
  const here = place ?? (cursor.here === null ? undefined : at.get(cursor.here));
  const current = id === null ? stages.length : (here?.stage ?? -1);
  const mark = (i: number) => {
    const name = stages[i]?.name ?? '';
    if (i < current) return cursor.reached.includes(name) ? 'STAGE_MARK_BEHIND' : 'STAGE_MARK_PASSED_BY';
    return i === current ? 'STAGE_MARK_CURRENT' : 'STAGE_MARK_AHEAD';
  };
  const dot = (node: string, j: number) => {
    if (cursor.skipped.includes(node)) return 'NODE_MARK_SKIPPED';
    if (here === undefined || j < here.index) return 'NODE_MARK_DONE';
    return j === here.index ? 'NODE_MARK_CURRENT' : 'NODE_MARK_AHEAD';
  };
  return stages.map((stage, i) => ({
    name: stage.name,
    mark: mark(i),
    nodes: stage.nodes.map((node, j) => ({
      id: node,
      mark: i === current ? dot(node, j) : i < current ? 'NODE_MARK_DONE' : 'NODE_MARK_AHEAD',
    })),
  }));
}

// --- building flows and actions -------------------------------------------------------------------------------------

/** The fake as the engine loads a scenario: the session over it, opened, `describe`d. */
export async function fakeScenario(
  fake: FakeScenario,
  timeout = 120,
): Promise<{ described: Described; session: ScenarioSession }> {
  const session = new ScenarioSession({ connect: () => fake, timeout });
  await session.open();
  return { described: describedOf(await session.describe()), session };
}

/** A node that finishes at once with `outcome`, its state unchanged (plus `fields`). */
export function passing(outcome: string, routes: Routes, fields: Json = {}): FakeNode {
  return {
    outcomes: [outcome],
    routes: nodeRouting(routes),
    step: (s) => ({ outcome, state: { ...s.state, ...fields } }),
  };
}

/** A node of `fakeFlow`: its routes come from the flow's. */
export type Work = Omit<FakeNode, 'routes'>;

/** A node's routes as written in code: one target, or per outcome a node id, `END` or `go`/`retry`/`back`/`end`. */
type Routes = string | Record<string, string | Route>;

/** A fake flow from its nodes and their routes written as in code. */
export function fakeFlow(
  start: string,
  nodes: Record<string, Work>,
  routes: Record<string, Routes>,
  more: Partial<FakeFlow> = {},
): FakeFlow {
  const routed = Object.fromEntries(
    Object.entries(nodes).map(([id, node]) => [id, { ...node, routes: nodeRouting(routes[id] ?? {}) }]),
  );
  return { start, nodes: routed, ...more };
}

/** A free-text answer: an object too. */
const TEXT = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
};

/** The agent as a call sends it (ProtoJSON): its .md with frontmatter, a provider, a model. */
export function agent(name: string, more: Json = {}): Json {
  const tools = name === 'writer' ? 'Read, Edit' : 'Read';
  return {
    name,
    provider: 'PROVIDER_ANTHROPIC',
    model: 'm',
    definition: `---\ndescription: ${name}\ntools: ${tools}\n---\nYou are ${name}.`,
    ...more,
  };
}

/** One call of an `agents` action: the agent by name, its label (default: the agent's name), a free-text schema. */
export function call(name: string, prompt: string, more: Json = {}): Json {
  return { agent: agent(name), label: name, prompt, output_schema: TEXT, ...more };
}

/** An `agents` action of one call (`call`'s arguments). */
export function agentCall(name: string, prompt: string, more: Json = {}): Json {
  return { agents: { calls: [call(name, prompt, more)] } };
}

/** The first call's result of an `agents` action's result: `{answer, session}`. */
export function answerOf(result: Json, i = 0): { answer: Json; session?: string } {
  const results = ((result.agents as Json | undefined)?.results ?? []) as { answer: Json; session?: string }[];
  const reply = results[i];
  if (reply === undefined) throw new Error('no agent result');
  return reply;
}

/** A toy over the fake's flows: its executor of a flow (the default one by default). */
export async function fakeToy(flows: Record<string, FakeFlow>, opts: ToyOptions & { timeout?: number } = {}) {
  const fake = new FakeScenario(flows);
  const { described, session } = await fakeScenario(fake, opts.timeout);
  const t = toy(opts);
  const executor = (name = fake.defaultFlow, extra: Partial<ExecutorOptions> = {}) => t.executor(name, session, extra);
  return { fake, described, session, t, executor };
}
