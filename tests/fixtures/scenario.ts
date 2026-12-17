/**
 * A scenario process for `scenario_client.test.ts`: the `ScenarioService` service on MUSHER_SCENARIO_SOCKET, its settings read
 * from the MUSHER_SCENARIO_* env vars at startup, made of the generated contract (`src/scenario/gen/`), nothing else of
 * musher. `bun scenario.ts <mode>`: `ok` serves both methods (one flow, one node `hello`: a session's start is its
 * checkpoint, the step says hello, then the run is done; the data shows the settings); the other modes misbehave on
 * purpose in the step — `crash` and `crash-once` (exit 3, once: `FIXTURE_DIR` remembers), `hang` (never answers),
 * `node-error` (ERROR_REASON_NODE_FAILED) — or at the start: `unknown-flow` (ERROR_REASON_UNKNOWN_FLOW, before any RunResponse); `silent` (never binds
 * the socket), `stubborn` (survives SIGTERM), `settings` (writes the settings it got to stderr, exits 4 without
 * serving). `FIXTURE_DIR/terminated` is written on SIGTERM.
 */

import { chmodSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http2';
import { join } from 'node:path';
import type { JsonObject, MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { ErrorInfoSchema } from '../../src/scenario/gen/google/rpc/error_details_pb.ts';
import {
  ErrorReason,
  ErrorReasonSchema,
  ScenarioService,
  Status,
  type RunRequest,
  type RunResponseSchema,
} from '../../src/scenario/gen/musher/scenario/v1/scenario_pb.ts';

const mode = process.argv[2] ?? 'ok';
const dir = process.env.FIXTURE_DIR ?? '';
const socket = process.env.MUSHER_SCENARIO_SOCKET ?? '';
const settings = {
  config_dir: process.env.MUSHER_SCENARIO_CONFIG_DIR,
  state_dir: process.env.MUSHER_SCENARIO_STATE_DIR,
  dry_run: process.env.MUSHER_SCENARIO_DRY_RUN === 'true',
  params: JSON.parse(process.env.MUSHER_SCENARIO_PARAMS ?? '{}') as JsonObject,
};

if (mode === 'settings') {
  process.stderr.write(`${JSON.stringify({ settings })}\n`);
  process.exit(4);
}

function refusal(code: Code, reason: ErrorReason, message: string, metadata: Record<string, string>): ConnectError {
  const info = {
    reason: ErrorReasonSchema.value[reason]?.name ?? reason.toString(),
    domain: 'musher.scenario.v1',
    metadata,
  };
  return new ConnectError(message, code, undefined, [{ desc: ErrorInfoSchema, value: info }]);
}

const NODE = { id: 'hello', routes: ['→ end'] };
const HELLO = { flow: 'main', node: 'hello', canSkip: false };
const data = (value: JsonObject) => new TextEncoder().encode(JSON.stringify(value));

type RunResponse = MessageInitShape<typeof RunResponseSchema>;

/** A session: Open, the start's checkpoint (unless resumed), the step `hello` — a `say`, its result — and the end. */
async function* run(requests: AsyncIterable<RunRequest>): AsyncGenerator<RunResponse> {
  const ups = requests[Symbol.asyncIterator]();
  const first = await ups.next();
  if (first.done) return;
  if (first.value.kind.case !== 'open') throw refusal(Code.InvalidArgument, ErrorReason.INVALID_REQUEST, 'no open', {});
  const open = first.value.kind.value;
  const flow = open.flow ?? open.resume?.position?.flow ?? 'main';
  if (mode === 'unknown-flow')
    throw refusal(Code.InvalidArgument, ErrorReason.UNKNOWN_FLOW, `no flow ${flow}`, { flow });
  yield { kind: { case: 'runtime', value: { env: {}, secret: {} } } };
  const state = { request: open.input?.request ?? '', mode, params: settings.params, dry_run: settings.dry_run };
  if (open.resume === undefined) {
    const start = { outcome: '', data: data(state), status: Status.NEXT, next: HELLO, view: {} };
    yield { kind: { case: 'checkpoint', value: start } };
  }
  if (mode === 'crash' || (mode === 'crash-once' && !existsSync(join(dir, 'crashed')))) {
    // The action's result acknowledges runtime and checkpoint before the process exits.
    yield { kind: { case: 'action', value: { action: { case: 'say', value: { text: 'ready to crash' } } } } };
    for (;;) {
      const next = await ups.next();
      if (next.done) return;
      if (next.value.kind.case === 'result') break;
    }
    if (dir) writeFileSync(join(dir, 'crashed'), '');
    process.stderr.write('panic: boom\n');
    process.exit(3);
  }
  if (mode === 'hang') await new Promise(() => undefined);
  if (mode === 'node-error')
    throw refusal(Code.Internal, ErrorReason.NODE_FAILED, 'the plan is empty', { flow: 'main', node: 'hello' });
  yield { kind: { case: 'action', value: { action: { case: 'say', value: { text: 'hello' } } } } };
  for (;;) {
    const next = await ups.next();
    if (next.done) return; // musher closed its side
    if (next.value.kind.case === 'result') break;
  }
  const done = {
    outcome: 'done',
    data: data({ ...state, said: 'hello', pid: process.pid }),
    status: Status.DONE,
    view: {},
  };
  yield { kind: { case: 'checkpoint', value: done } };
}

const routes = connectNodeAdapter({
  routes: (router) =>
    router.service(ScenarioService, {
      describe: () => ({ defaultFlow: 'main', flows: [{ name: 'main', start: 'hello', nodes: [NODE] }] }),
      run,
    }),
});

process.stderr.write('starting\n');
console.log('ready'); // stdout is no protocol now: it goes to the log too
process.on('SIGTERM', () => {
  if (dir) writeFileSync(join(dir, 'terminated'), '');
  if (mode === 'stubborn') return;
  rmSync(socket, { force: true });
  process.exit(0);
});
if (mode === 'stubborn' || mode === 'silent') setInterval(() => undefined, 1000);
if (mode !== 'silent') {
  const server = createServer(routes);
  server.on('error', (error) => {
    process.stderr.write(`server: ${error.message}\n`);
    if (!server.listening) process.exit(1);
  });
  server.listen(socket, () => chmodSync(socket, 0o600));
}
