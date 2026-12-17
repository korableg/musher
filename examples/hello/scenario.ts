/**
 * The hello scenario, as the process musher talks to (`scenario:` in musher.yaml): a gRPC server of musher's
 * `ScenarioService` service (`proto/musher/scenario/v1/scenario.proto`) on the unix socket MUSHER_SCENARIO_SOCKET names, the run's settings
 * read once at startup from the MUSHER_SCENARIO_CONFIG_DIR, _STATE_DIR, _DRY_RUN and _PARAMS env vars. Nothing here is
 * imported from musher: `gen/` is generated from the .proto (`bun run proto:gen`), the runtime is `@bufbuild/protobuf`,
 * `@connectrpc/connect` and `@connectrpc/connect-node` — the contract is the whole tie; any language with gRPC would do.
 *
 * One flow, two nodes: `write` (the writer agent writes a note on the request) and `approve` (the developer accepts it,
 * sends it back — with a remark, the choice's comment — or aborts; the remarks so far are a collapsed block). The
 * scenario routes the run itself, in a session (`run`, one stream per `musher run` or `musher resume`): `Open` starts
 * the run (its first checkpoint: the first step) or resumes it from the last checkpoint's data; then each step's
 * actions go down, their results come up, and once a step is over its checkpoint goes down — the data (`{format, note,
 * remarks}` as JSON, musher's to keep), where the run goes (`ROUTES`: its `status` — the next step, or the run done or
 * stopped by the developer) and what a frontend shows of it (`view`) — and the scenario goes on to the next step by
 * itself. No step here is ever passed by (`skipped`).
 *
 * The agents are the scenario's too: musher knows none of them. The writer is defined here (`WRITER`: its provider and
 * model, its `.md` read from `agents/` next to scenario.ts, read-only access) and sent whole with each call, with a
 * prompt this process renders itself (`writePrompt`) and its answer's JSON Schema (`NOTE`: the note as `{text}`). Its
 * result is always the answer: a call that can't be done (the agent failed, timed out, answered off the schema) fails
 * the run at `write` on musher's side, and `musher resume` asks again.
 *
 * A node is a handler replayed from the step's results, kept in memory for the session: `visit.do(action)` gives the
 * result of the visit's k-th action, or — when musher hasn't done it yet — stops the handler and sends musher the
 * action. So a handler asks the same things in the same order for the same data and results: a step that runs again
 * in a new session (after a form, a crash) starts over from none, and musher answers from what it kept.
 */

import { chmodSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http2';
import { join } from 'node:path';
import type { JsonObject, MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { ErrorInfoSchema } from './gen/google/rpc/error_details_pb.ts';
import {
  Comment,
  Effort,
  ErrorReason,
  ErrorReasonSchema,
  Level,
  NodeMark,
  Provider,
  ScenarioService,
  StageMark,
  Status,
  type ActionResult,
  type ActionSchema,
  type AgentSchema,
  type AskCallSchema,
  type Open,
  type Resume,
  type RunRequest,
  type RunResponseSchema,
  type ViewSchema,
} from './gen/musher/scenario/v1/scenario_pb.ts';

/** What the scenario keeps of a run: musher stores it with each checkpoint and gives it back on a resume. */
interface Data {
  format: 1;
  note: string; // the writer's latest note
  remarks: string[]; // the developer's remarks: from the form, and the supervisor's
}

/** The run's request and repo: given in every Open, not kept in the data. */
interface Input {
  request: string;
  repo: string;
}

const FLOW = 'hello';
const START = 'write';

/** How a run is over: its work finished, or the developer stopped it. */
type End = 'done' | 'stopped';
const END_STATUS: Record<End, Status> = { done: Status.DONE, stopped: Status.STOPPED };

/** Where each outcome of each node leads: a node, or the run's end — done or stopped. */
type Route = { goto: string } | { end: End };
const ROUTES: Record<string, Record<string, Route>> = {
  write: { done: { goto: 'approve' } },
  approve: { approve: { end: 'done' }, redo: { goto: 'write' }, abort: { end: 'stopped' } },
};

/** What `musher nodes` and `musher flows` show. */
const NODES = [
  { id: 'write', routes: ['→ approve'] },
  { id: 'approve', routes: ['approve → end', 'redo → write', 'abort → end (stopped)'] },
];

/** The rail a frontend draws: a stage per node. */
const STAGES = [
  { name: 'заметка', nodes: ['write'] },
  { name: 'решение', nodes: ['approve'] },
];

// --- the nodes ------------------------------------------------------------------------------------------------------

/** An action as the step sends it: one case of `Action.action`. */
type Ask = MessageInitShape<typeof ActionSchema>['action'];

interface Finish {
  outcome: string;
  data: Data;
}

/** Thrown by `Visit.do` when the action has no result yet: the step sends the action. */
class Yield {
  constructor(readonly action: Ask) {}
}

class Visit {
  private k = 0;
  constructor(private readonly results: readonly ActionResult[]) {}

  do(action: Ask): ActionResult['result'] {
    const result = this.results[this.k++];
    if (result === undefined) throw new Yield(action);
    return result.result;
  }
}

/** The writer's answer: the note, free text in an object (an answer is always one). */
const NOTE: JsonObject = {
  type: 'object',
  properties: { text: { type: 'string', description: 'The note, in markdown.' } },
  required: ['text'],
  additionalProperties: false,
};

/** The writer's prompt: the request, and the developer's remarks on the previous version if any. */
function writePrompt(input: Input, data: Data): string {
  const lines = ['Write a short note on this request:', '', input.request];
  if (data.remarks.length)
    lines.push('', "The developer's remarks on the previous version:", ...data.remarks.map((r) => `- ${r}`));
  return lines.join('\n');
}

const HANDLERS: Record<string, (input: Input, data: Data, visit: Visit) => Finish> = {
  write(input, data, visit) {
    visit.do({ case: 'say', value: { text: data.note ? 'переписываю заметку' : 'пишу заметку' } });
    const call = { agent: WRITER, label: 'write', prompt: writePrompt(input, data), outputSchema: NOTE };
    const result = visit.do({ case: 'agents', value: { calls: [call] } });
    if (result.case !== 'agents') throw new Error(`the agents' result is ${result.case}`);
    const written = result.value.results[0];
    if (written === undefined) throw new Error("no result for the writer's call");
    const text = written.answer?.text;
    return { outcome: 'done', data: { ...data, note: typeof text === 'string' ? text : '' } };
  },

  approve(_input, data, visit) {
    const form: MessageInitShape<typeof AskCallSchema> = {
      title: 'Заметка готова',
      blocks: [
        { text: data.note, markdown: true },
        ...(data.remarks.length
          ? [
              {
                title: 'Замечания',
                text: data.remarks.map((r) => `- ${r}`).join('\n'),
                markdown: true,
                collapsed: true,
              },
            ]
          : []),
      ],
      choices: [
        { name: 'approve', label: 'принять' },
        { name: 'redo', label: 'переписать', comment: Comment.OPTIONAL },
        { name: 'abort', label: 'прервать', level: Level.DANGER },
      ],
      default: 'approve',
    };
    const decision = visit.do({ case: 'ask', value: form });
    if (decision.case !== 'ask') throw new Error(`the form's result is ${decision.case}`);
    const choice = decision.value.choice ?? '';
    const remark = decision.value.comment?.trim() ?? '';
    const remarks = choice === 'redo' && remark ? [...data.remarks, `(approve) ${remark}`] : data.remarks;
    return { outcome: choice, data: { ...data, remarks } };
  },
};

// --- the run --------------------------------------------------------------------------------------------------------

type RunResponse = MessageInitShape<typeof RunResponseSchema>;

/** An error status with the ErrorInfo musher reads: its reason, the fields that go with it. */
function refusal(code: Code, reason: ErrorReason, message: string, metadata: Record<string, string>): ConnectError {
  const info = {
    reason: ErrorReasonSchema.value[reason]?.name ?? reason.toString(),
    domain: 'musher.scenario.v1',
    metadata,
  };
  return new ConnectError(message, code, undefined, [{ desc: ErrorInfoSchema, value: info }]);
}

function offOrder(message: string): ConnectError {
  return refusal(Code.InvalidArgument, ErrorReason.INVALID_REQUEST, message, {});
}

/**
 * The routes with `--route` over them: `node:outcome:field=value`, the fields `goto` (a node, or `end`: done) and `end`
 * (`done` or `stopped`).
 */
function routed(overrides: readonly string[]): Record<string, Record<string, Route>> {
  const routes = structuredClone(ROUTES);
  for (const text of overrides) {
    const bad = (why: string) =>
      refusal(Code.InvalidArgument, ErrorReason.INVALID_ROUTE, `--route ${text}: ${why}`, { flow: FLOW, route: text });
    const match = /^([^:]+):([^:]+):(\w+)=(.*)$/.exec(text);
    if (match === null) throw bad('node:outcome:field=value');
    const [, node = '', outcome = '', field = '', value = ''] = match;
    const current = routes[node]?.[outcome];
    if (current === undefined) throw bad(`no route for ${outcome} of ${node}`);
    if (field === 'goto')
      routes[node] = { ...routes[node], [outcome]: value === 'end' ? { end: 'done' } : { goto: value } };
    else if (field !== 'end') throw bad(`no field ${field} (goto, end)`);
    else if (value === 'done' || value === 'stopped') routes[node] = { ...routes[node], [outcome]: { end: value } };
    else throw bad(`end=${value}: done or stopped`);
  }
  return routes;
}

function position(node: string) {
  return { flow: FLOW, node, canSkip: false };
}

/** The data as musher keeps it: UTF-8 JSON. */
function encode(data: Data): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(data));
}

/** The data a resume brings back; anything else than this scenario's is ERROR_REASON_INVALID_STATE. */
function decode(bytes: Uint8Array, where: { flow: string; node: string }): Data {
  const invalid = (why: string) => refusal(Code.InvalidArgument, ErrorReason.INVALID_STATE, `the data ${why}`, where);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw invalid('is not JSON');
  }
  const data = parsed as Partial<Data> | null;
  if (data?.format !== 1) throw invalid('is not of format 1');
  if (typeof data.note !== 'string' || !Array.isArray(data.remarks) || data.remarks.some((r) => typeof r !== 'string'))
    throw invalid("doesn't fit {note, remarks}");
  return { format: 1, note: data.note, remarks: data.remarks };
}

/** What a frontend shows of the run at `node` (null: the end). */
function view(node: string | null): MessageInitShape<typeof ViewSchema> {
  const at = node === null ? -1 : STAGES.findIndex((stage) => stage.nodes.includes(node));
  const stages = STAGES.map((stage, i) => ({
    name: stage.name,
    mark: node === null || i < at ? StageMark.BEHIND : i === at ? StageMark.CURRENT : StageMark.AHEAD,
    nodes: stage.nodes.map((id) => ({
      id,
      mark: id === node ? NodeMark.CURRENT : i < at || node === null ? NodeMark.DONE : NodeMark.AHEAD,
    })),
  }));
  return { stages };
}

/** The step played over its results so far: its end, or the action it asks next. */
function play(node: string, input: Input, data: Data, results: readonly ActionResult[]): Finish | Yield {
  const handler = HANDLERS[node];
  try {
    if (handler === undefined) throw new Error(`no node ${node}`);
    return handler(input, data, new Visit(results));
  } catch (thrown) {
    if (thrown instanceof Yield) return thrown;
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    throw refusal(Code.Internal, ErrorReason.NODE_FAILED, message, { flow: FLOW, node });
  }
}

/** The start: the flow, `--skip` and `--route` checked; the first checkpoint's data. */
function begin(open: Open): { data: Data; node: string; routes: Record<string, Record<string, Route>> } {
  const flow = open.flow ?? FLOW;
  if (flow !== FLOW) throw refusal(Code.InvalidArgument, ErrorReason.UNKNOWN_FLOW, `no flow ${flow}`, { flow });
  for (const node of open.skip) {
    const why = `--skip ${node}: no node of ${FLOW} can be passed by`;
    throw refusal(Code.InvalidArgument, ErrorReason.INVALID_SKIP, why, { flow: FLOW, node });
  }
  return { data: { format: 1, note: '', remarks: [] }, node: START, routes: routed(open.routes) };
}

/** A resume: the position's flow, `--route`, the data and the position's node checked. */
function restore(
  open: Open,
  resume: Resume,
): { data: Data; node: string; routes: Record<string, Record<string, Route>> } {
  const where = { flow: resume.position?.flow ?? '', node: resume.position?.node ?? '' };
  if (where.flow !== FLOW)
    throw refusal(Code.InvalidArgument, ErrorReason.UNKNOWN_FLOW, `no flow ${where.flow}`, { flow: where.flow });
  const routes = routed(open.routes);
  const data = decode(resume.data, where);
  if (!(where.node in HANDLERS))
    throw refusal(Code.InvalidArgument, ErrorReason.UNKNOWN_NODE, `no node ${where.node}`, where);
  return { data, node: where.node, routes };
}

/**
 * A session: Open, then the steps one after another — each step's actions down, their results (and the developer's
 * remarks) up, its checkpoint down — until the run's end, or until musher closes its side (a form, Ctrl-C).
 */
async function* run(requests: AsyncIterable<RunRequest>): AsyncGenerator<RunResponse> {
  const ups = requests[Symbol.asyncIterator]();
  const first = await ups.next();
  if (first.done) return;
  if (first.value.kind.case !== 'open') throw offOrder("the first up message isn't open");
  const open = first.value.kind.value;
  const input: Input = { request: open.input?.request ?? '', repo: open.input?.repo ?? '' };
  const resume = open.resume;
  const at = resume === undefined ? begin(open) : restore(open, resume);
  const { routes } = at;
  yield { kind: { case: 'runtime', value: { env: {}, secret: {} } } };
  let { data, node } = at;
  if (resume === undefined) {
    const start = { outcome: '', data: encode(data), status: Status.NEXT, next: position(node) };
    yield { kind: { case: 'checkpoint', value: { ...start, view: view(node) } } };
  }
  for (;;) {
    const results: ActionResult[] = [];
    const taken: string[] = []; // the remarks read during this step: its checkpoint takes them
    let played = play(node, input, data, results);
    while (played instanceof Yield) {
      yield { kind: { case: 'action', value: { action: played.action } } };
      const result = await answer(ups, node, taken);
      if (result === null) return; // musher closed its side: the session is over
      results.push(result);
      played = play(node, input, data, results);
    }
    const { outcome } = played;
    data = { ...played.data, remarks: [...played.data.remarks, ...taken] };
    const route = routes[node]?.[outcome];
    if (route === undefined)
      throw refusal(Code.Internal, ErrorReason.NODE_FAILED, `outcome ${JSON.stringify(outcome)} has no route`, {
        flow: FLOW,
        node,
      });
    const next = 'goto' in route ? route.goto : null;
    const checkpoint = {
      outcome,
      data: encode(data),
      ...('goto' in route ? { status: Status.NEXT, next: position(route.goto) } : { status: END_STATUS[route.end] }),
      view: view(next),
    };
    yield { kind: { case: 'checkpoint', value: checkpoint } };
    if (next === null) return;
    node = next;
  }
}

/** The pending action's result, the remarks before it taken; null: musher closed its side. */
async function answer(ups: AsyncIterator<RunRequest>, node: string, taken: string[]): Promise<ActionResult | null> {
  for (;;) {
    const next = await ups.next();
    if (next.done) return null;
    const up = next.value.kind;
    switch (up.case) {
      case 'remark':
        taken.push(up.value.text);
        continue;
      case 'result':
        if (up.value.result.case === undefined) throw offOrder('a result without a case');
        return up.value;
      case 'skipNow':
        throw offOrder(`${node} can't be passed by`);
      case 'open':
        throw offOrder('a second open');
      case undefined:
        throw offOrder('an up message without a case');
    }
  }
}

// --- the run's settings: the same for the whole process, read once before serving ---------------------------------

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is not set: musher starts this process`);
  return value;
}

const settings = {
  config_dir: requiredEnv('MUSHER_SCENARIO_CONFIG_DIR'),
  state_dir: requiredEnv('MUSHER_SCENARIO_STATE_DIR'),
  dry_run: requiredEnv('MUSHER_SCENARIO_DRY_RUN') === 'true',
  params: JSON.parse(requiredEnv('MUSHER_SCENARIO_PARAMS')) as JsonObject,
};

function writerSettings(
  params: JsonObject,
): Pick<MessageInitShape<typeof AgentSchema>, 'provider' | 'model' | 'effort'> {
  const writer = params.writer;
  if (writer === undefined) return { provider: Provider.ANTHROPIC, model: 'sonnet', effort: Effort.LOW };
  if (writer === null || typeof writer !== 'object' || Array.isArray(writer))
    throw new Error('params.writer must be an object with provider, model and effort');
  const provider =
    writer.provider === 'anthropic' ? Provider.ANTHROPIC : writer.provider === 'openai' ? Provider.OPENAI : null;
  const efforts: Record<string, Effort> = {
    minimal: Effort.MINIMAL,
    low: Effort.LOW,
    medium: Effort.MEDIUM,
    high: Effort.HIGH,
    xhigh: Effort.XHIGH,
    max: Effort.MAX,
  };
  const effort =
    typeof writer.effort === 'string' && Object.hasOwn(efforts, writer.effort) ? efforts[writer.effort] : undefined;
  if (provider === null || typeof writer.model !== 'string' || !writer.model.trim() || effort === undefined)
    throw new Error(
      'params.writer requires provider anthropic|openai, a nonempty model and effort minimal|low|medium|high|xhigh|max',
    );
  return { provider, model: writer.model, effort };
}

const WRITER: MessageInitShape<typeof AgentSchema> = {
  name: 'writer',
  ...writerSettings(settings.params),
  definition: readFileSync(join(import.meta.dirname, 'agents', 'writer.md'), 'utf8'),
  readOnly: true,
};

const service = connectNodeAdapter({
  routes: (router) =>
    router.service(ScenarioService, {
      describe: () => ({ defaultFlow: FLOW, flows: [{ name: FLOW, start: START, nodes: NODES }] }),
      run,
    }),
});

// --- the process: serve on the socket musher names, until SIGTERM -------------------------------------------------

const socket = process.env.MUSHER_SCENARIO_SOCKET;
if (!socket) throw new Error('MUSHER_SCENARIO_SOCKET is not set: musher starts this process');
const server = createServer(service);
server.on('error', (error) => {
  console.error(`hello: ${error.message}`);
  if (!server.listening) process.exit(1); // the socket can't be bound; later errors are a connection's, not fatal
});
server.listen(socket, () => chmodSync(socket, 0o600));
process.on('SIGTERM', () => {
  server.close();
  rmSync(socket, { force: true });
  process.exit(0);
});
