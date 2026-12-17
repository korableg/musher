/**
 * A scenario process for `plain.test.ts`, made of the generated contract only (`src/scenario/gen/`): the `ScenarioService`
 * service on MUSHER_SCENARIO_SOCKET, one flow `note` without agents — `ask` (a form of one multiline field) and `gate`
 * (what was typed; accept or stop) — routed by the scenario itself, in a session per start/resume. A node is a handler
 * replayed from the step's results, as in examples/hello; the data is `{note}` as JSON.
 */

import { rmSync } from 'node:fs';
import { createServer } from 'node:http2';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import {
  FieldType,
  ScenarioService,
  Status,
  type ActionResult,
  type AskCallSchema,
  type AskResult,
  type RunRequest,
  type RunResponseSchema,
} from '../../src/scenario/gen/musher/scenario/v1/scenario_pb.ts';

type Form = MessageInitShape<typeof AskCallSchema>;
type RunResponse = MessageInitShape<typeof RunResponseSchema>;

interface Data {
  note: string;
}

/** Where each outcome leads: a node, or the run's end — done or stopped. */
const ROUTES: Record<string, Record<string, { goto: string } | { end: Status }>> = {
  ask: { done: { goto: 'gate' } },
  gate: { ok: { end: Status.DONE }, stop: { end: Status.STOPPED } },
};

const NODES_INFO = [
  { id: 'ask', routes: ['→ gate'] },
  { id: 'gate', routes: ['ok → end', 'stop → end (stopped)'] },
];

/** Thrown when the form has no answer yet: the step sends it. */
class Yield {
  constructor(readonly form: Form) {}
}

const NODES: Record<string, (data: Data, ask: (form: Form) => AskResult) => { outcome: string; data: Data }> = {
  ask(data, ask) {
    const d = ask({ title: 'Задача', fields: [{ name: 'note', label: 'Текст', type: FieldType.MULTILINE }] });
    return { outcome: 'done', data: { ...data, note: d.values.note?.text ?? '' } };
  },
  gate(data, ask) {
    const d = ask({
      title: 'Готово',
      blocks: [{ text: data.note }],
      default: 'ok',
      choices: [
        { name: 'ok', label: 'принять' },
        { name: 'stop', label: 'стоп' },
      ],
    });
    return { outcome: d.choice ?? '', data };
  },
};

const position = (node: string) => ({ flow: 'note', node, canSkip: false });
const encode = (data: Data) => new TextEncoder().encode(JSON.stringify(data));

/** The step played over its results so far: its end, or the form it asks. */
function play(node: string, data: Data, results: readonly ActionResult[]): { outcome: string; data: Data } | Yield {
  let k = 0;
  const ask = (form: Form): AskResult => {
    const result = results[k++]?.result;
    if (result === undefined) throw new Yield(form);
    if (result.case !== 'ask') throw new Error(`a result of ${result.case} for a form`);
    return result.value;
  };
  try {
    return (NODES[node] as (typeof NODES)[string])(data, ask);
  } catch (thrown) {
    if (thrown instanceof Yield) return thrown;
    throw thrown;
  }
}

async function* run(requests: AsyncIterable<RunRequest>): AsyncGenerator<RunResponse> {
  const ups = requests[Symbol.asyncIterator]();
  const first = await ups.next();
  if (first.done || first.value.kind.case !== 'open') return;
  yield { kind: { case: 'runtime', value: {} } };
  const resume = first.value.kind.value.resume;
  let node = resume?.position?.node ?? 'ask';
  let data: Data = resume ? (JSON.parse(new TextDecoder().decode(resume.data)) as Data) : { note: '' };
  if (resume === undefined)
    yield {
      kind: {
        case: 'checkpoint',
        value: { outcome: '', data: encode(data), status: Status.NEXT, next: position(node) },
      },
    };
  for (;;) {
    const results: ActionResult[] = [];
    let played = play(node, data, results);
    while (played instanceof Yield) {
      yield { kind: { case: 'action', value: { action: { case: 'ask', value: played.form } } } };
      const up = await ups.next();
      if (up.done || up.value.kind.case !== 'result') return; // musher closed its side
      results.push(up.value.kind.value);
      played = play(node, data, results);
    }
    data = played.data;
    const route = ROUTES[node]?.[played.outcome];
    if (route === undefined) throw new Error(`${node}: outcome ${played.outcome} has no route`);
    const where = 'goto' in route ? { status: Status.NEXT, next: position(route.goto) } : { status: route.end };
    yield { kind: { case: 'checkpoint', value: { outcome: played.outcome, data: encode(data), ...where } } };
    if (!('goto' in route)) return;
    node = route.goto;
  }
}

const socket = process.env.MUSHER_SCENARIO_SOCKET ?? '';
const server = createServer(
  connectNodeAdapter({
    routes: (router) =>
      router.service(ScenarioService, {
        describe: () => ({ defaultFlow: 'note', flows: [{ name: 'note', start: 'ask', nodes: NODES_INFO }] }),
        run,
      }),
  }),
);
server.listen(socket);
process.on('SIGTERM', () => {
  rmSync(socket, { force: true });
  process.exit(0);
});
