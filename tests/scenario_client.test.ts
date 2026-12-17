/**
 * The scenario's process over gRPC (`ScenarioClient`, `ScenarioSession`, `RunSession`). In-process — the client's
 * channel on a duplex pair to a Connect server in this test, no socket — `describe` and a run's session (Open first,
 * the RunResponses, the results and remarks up, the half-close), the errors by their reason and code, the turn's timer that
 * stops the process, `close`. Against a real child (`fixtures/scenario.ts` run by this Bun, on its unix socket;
 * skipped where listening on one isn't allowed) — the start, stdout and stderr in the log, SIGTERM and the socket
 * removed, a crash (and a fresh process after it), a turn past its time, a node error, a refusal before the first
 * RunResponse, a process that never binds, one that ignores SIGTERM. Without a socket at all: a program that isn't there;
 * the settings — env vars the process reads.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http2';
import { join } from 'node:path';
import { duplexPair, PassThrough } from 'node:stream';
import { describe, expect, test } from 'bun:test';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { Redactor } from '../src/engine/redact.ts';
import {
  MAX_SOCKET_PATH,
  ScenarioClient,
  ScenarioClosed,
  type ScenarioProcess,
  type ScenarioSocket,
} from '../src/scenario/client.ts';
import {
  ERROR_DOMAIN,
  ErrorInfoSchema,
  ErrorReason,
  reasonName,
  ScenarioService,
  Status,
  type OpenInit,
  type RunRequest,
  type RunResponse,
  type RunResponseSchema,
} from '../src/scenario/protocol.ts';
import type { RunSession } from '../src/scenario/run_session.ts';
import { ScenarioError, ScenarioSession } from '../src/scenario/session.ts';
import { canListen, warnIfNoSockets } from './sockets.ts';
import { tempDir } from './toy.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'scenario.ts');
const SETTINGS = { config_dir: '/c', state_dir: '/s', dry_run: true, params: { a: 1 } };
/** A run's start, and its resume at the step `hello`. */
const OPEN: OpenInit = { run: 'run-1', input: { request: 'x', repo: '/r' }, flow: 'main', skip: [], routes: [] };
const HELLO = { flow: 'main', node: 'hello', canSkip: false };
const RESUME: OpenInit = { ...OPEN, resume: { position: HELLO, data: new TextEncoder().encode('{}') } };
const SAY = { result: { case: 'say' as const, value: {} } };

type RunResponseInit = MessageInitShape<typeof RunResponseSchema>;
const checkpoint = (value: Extract<RunResponseInit['kind'], { case: 'checkpoint' }>['value']): RunResponseInit => ({
  kind: { case: 'checkpoint', value },
});
const say = (text: string): RunResponseInit => ({
  kind: { case: 'action', value: { action: { case: 'say', value: { text } } } },
});
const RUNTIME: RunResponseInit = { kind: { case: 'runtime', value: {} } };
const START = checkpoint({ outcome: '', status: Status.NEXT, next: HELLO, view: {} });
const DONE = checkpoint({ outcome: 'done', status: Status.DONE, view: {} });

/** A checkpoint's data as the fixture writes it (JSON), else null. */
function dataOf(down: RunResponse): unknown {
  return down.kind.case === 'checkpoint' ? JSON.parse(new TextDecoder().decode(down.kind.value.data)) : null;
}

/** What a RunRequest is, for the record: its case, a remark with its text. */
function upOf(up: RunRequest): string {
  return up.kind.case === 'remark' ? `remark ${up.kind.value.text}` : String(up.kind.case);
}

// --- in-process: the channel on a duplex pair --------------------------------------------------------------------

/** A process that is only its signals: SIGTERM ends it unless `stubborn`. */
function fakeProcess(stubborn = false): ScenarioProcess & { signals: string[] } {
  let end: (how: string) => void = () => undefined;
  const exited = new Promise<string>((resolve) => (end = resolve));
  const signals: string[] = [];
  return {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exited,
    signals,
    kill(signal) {
      signals.push(signal);
      if (signal === 'SIGKILL' || !stubborn) end(`killed by ${signal}`);
    },
  };
}

/** The service in this process, reached through a duplex pair per connection. */
function inProcess(impl: Partial<ServiceImpl<typeof ScenarioService>>): ScenarioSocket & { removed: number } {
  const server = createServer(connectNodeAdapter({ routes: (router) => router.service(ScenarioService, impl) }));
  const socket = {
    path: '(in-process)',
    removed: 0,
    connect() {
      const [ours, theirs] = duplexPair();
      server.emit('connection', theirs);
      return ours;
    },
    accepts: async () => true,
    remove: () => void socket.removed++,
  };
  return socket;
}

function refusal(
  code: Code,
  reason: ErrorReason,
  message: string,
  metadata: Record<string, string> = {},
): ConnectError {
  const info = { reason: reasonName(reason), domain: ERROR_DOMAIN, metadata };
  return new ConnectError(message, code, undefined, [{ desc: ErrorInfoSchema, value: info }]);
}

function inProcessSession(
  impl: Partial<ServiceImpl<typeof ScenarioService>>,
  opts: { stubborn?: boolean; timeout?: number } = {},
) {
  const child = fakeProcess(opts.stubborn);
  const socket = inProcess(impl);
  const client = new ScenarioClient(child, socket);
  const s = new ScenarioSession({ connect: () => client, timeout: opts.timeout ?? 30 });
  return { s, client, child, socket };
}

/** The Open of a session the server reads first, and the rest of its RunRequests. */
async function opened(requests: AsyncIterable<RunRequest>) {
  const ups = requests[Symbol.asyncIterator]();
  const first = await ups.next();
  if (first.done || first.value.kind.case !== 'open') throw new Error('no open');
  return { open: first.value.kind.value, ups };
}

describe('the channel (in-process)', () => {
  test('describe; a session: Open first, the RunResponses, a remark and a result up, the half-close; no message carries the settings', async () => {
    const seen: string[] = [];
    const { s, client, child, socket } = inProcessSession({
      describe: () => ({
        defaultFlow: 'main',
        flows: [{ name: 'main', start: 'hello', nodes: [{ id: 'hello', routes: ['→ end'] }] }],
      }),
      run: async function* (requests) {
        const { open, ups } = await opened(requests);
        seen.push(`open ${open.run}`, ...Object.keys(open).filter((k) => /config|dry|param|state_dir/i.test(k)));
        yield RUNTIME;
        yield START;
        yield say('hi');
        for (let up = await ups.next(); !up.done; up = await ups.next()) {
          seen.push(upOf(up.value));
          if (up.value.kind.case === 'result') yield DONE;
        }
        seen.push('end of input');
      },
    });
    await s.open();
    expect((await s.describe()).flows[0]?.nodes[0]).toMatchObject({ id: 'hello', routes: ['→ end'] });

    const run = await s.run(OPEN);
    expect(run.answered).toBe(false);
    const start = await run.next();
    expect(run.answered).toBe(true);
    expect(start.kind).toMatchObject({ case: 'checkpoint', value: { outcome: '', status: Status.NEXT, next: HELLO } });
    expect((await run.next()).kind).toMatchObject({
      case: 'action',
      value: { action: { case: 'say', value: { text: 'hi' } } },
    });
    run.remark('keep it short');
    run.result(SAY);
    expect((await run.next()).kind).toMatchObject({
      case: 'checkpoint',
      value: { outcome: 'done', status: Status.DONE },
    });
    await run.end();
    expect(seen).toEqual(['open run-1', 'remark keep it short', 'result', 'end of input']);

    await s.close();
    expect(child.signals).toEqual(['SIGTERM']);
    expect(socket.removed).toBeGreaterThan(0);
    expect((await client.closed).message).toBe('scenario closed');
    expect(client.alive).toBe(false);
  });

  test("errors by their reason: a node's failure is its message; a refusal says the method and the reason, and carries both; a RunResponse off the contract", async () => {
    const { s } = inProcessSession({
      run: async function* (requests) {
        const { open } = await opened(requests);
        const where = { flow: 'main', node: 'hello' };
        switch (open.run) {
          case 'boom':
            throw refusal(Code.Internal, ErrorReason.NODE_FAILED, 'the plan is empty', where);
          case 'odd':
            throw refusal(Code.Internal, ErrorReason.NONDETERMINISTIC_STEP, 'action 2 is exec, its result agents');
          case 'stale':
            throw refusal(Code.InvalidArgument, ErrorReason.INVALID_STATE, "the data is not this scenario's", where);
          case 'late':
            yield RUNTIME;
            yield START;
            throw refusal(Code.InvalidArgument, ErrorReason.INVALID_REQUEST, 'a result with no action pending');
          case 'blank':
            yield { kind: { case: undefined } };
            return;
          case 'caseless':
            yield { kind: { case: 'action', value: {} } };
            return;
          case 'statusless':
            yield checkpoint({ outcome: '' });
            return;
          case 'next-less':
            yield checkpoint({ outcome: '', status: Status.NEXT });
            return;
          default:
            return; // ends without a RunResponse
        }
      },
    });
    const opening = async (run: string): Promise<{ session: RunSession; error: unknown }> => {
      const session = await s.run({ ...OPEN, run });
      const error = await session.next().catch((e: unknown) => e);
      await session.end();
      return { session, error };
    };

    expect((await opening('boom')).error).toEqual(new Error('the plan is empty'));
    expect((await opening('odd')).error).toEqual(new Error('action 2 is exec, its result agents'));
    const stale = await opening('stale');
    expect(stale.error).toBeInstanceOf(ScenarioError);
    expect(stale.error).toMatchObject({
      message: "scenario run: the data is not this scenario's (ERROR_REASON_INVALID_STATE)",
      reason: 'ERROR_REASON_INVALID_STATE',
      code: Code.InvalidArgument,
    });
    expect(stale.session.answered).toBe(false); // a refusal: before the first RunResponse

    const late = await s.run({ ...OPEN, run: 'late' });
    await late.next();
    await expect(late.next()).rejects.toMatchObject({
      reason: 'ERROR_REASON_INVALID_REQUEST',
      code: Code.InvalidArgument,
    });
    expect(late.answered).toBe(true); // not a refusal any more: the executor fails the node
    await late.end();

    const offContract: [string, string][] = [
      ['blank', 'scenario run: a down message without an action, checkpoint or runtime'],
      ['caseless', 'scenario run: an action without a case'],
      ['statusless', 'scenario run: a checkpoint without a status'],
      ['next-less', 'scenario run: a checkpoint of STATUS_NEXT without next'],
      ['quiet', 'scenario run: the session ended without an answer'],
    ];
    for (const [run, message] of offContract) expect((await opening(run)).error).toEqual(new ScenarioError(message));
    await expect(s.describe()).rejects.toThrow(/^scenario describe: .*not implemented/);
    await s.close();
  });

  test("the scenario's turn is timed: past it the process is stopped, the next session starts a new one; musher's turn isn't", async () => {
    const clients: ScenarioClient[] = [];
    const children: ReturnType<typeof fakeProcess>[] = [];
    const s = new ScenarioSession({
      connect: () => {
        const child = fakeProcess();
        children.push(child);
        const client = new ScenarioClient(
          child,
          inProcess({
            run: async function* (requests) {
              const { open, ups } = await opened(requests);
              if (open.run === 'slow') await new Promise(() => undefined);
              yield RUNTIME;
              yield say('hi');
              await ups.next(); // the result, however long musher took
              yield DONE;
            },
          }),
        );
        clients.push(client);
        return client;
      },
      timeout: 1,
    });

    const slow = await s.run({ ...OPEN, run: 'slow' });
    const started = Date.now();
    await expect(slow.next()).rejects.toThrow('scenario run: run: no answer in 1s — the scenario is stopped');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(children[0]?.signals).toEqual(['SIGTERM']);
    await slow.end();

    const run = await s.run(OPEN);
    expect((await run.next()).kind.case).toBe('action');
    await new Promise((resolve) => setTimeout(resolve, 1300)); // musher's turn: longer than the timeout
    run.result(SAY);
    expect((await run.next()).kind.case).toBe('checkpoint');
    await run.end();
    expect(clients.length).toBe(2);
    await s.close();
  });

  test("end(): musher's side closed — nothing more goes up; a response that doesn't end is cancelled after a second", async () => {
    let ended = false;
    const { s } = inProcessSession({
      run: async function* (requests) {
        const { open, ups } = await opened(requests);
        yield RUNTIME;
        yield START;
        ended = (await ups.next()).done ?? false; // the half-close
        if (open.run === 'stuck') await new Promise(() => undefined);
        yield say('after the end'); // dropped
      },
    });

    const run = await s.run(OPEN);
    await run.next();
    const started = Date.now();
    const ending = run.end();
    expect(run.end()).toBe(ending); // idempotent
    await ending;
    expect(Date.now() - started).toBeLessThan(500);
    expect(ended).toBe(true);
    expect(() => run.result(SAY)).toThrow(new ScenarioError('scenario run: the session is over'));
    await expect(run.next()).rejects.toThrow(new ScenarioError('scenario run: the session is over'));

    const stuck = await s.run({ ...OPEN, run: 'stuck' });
    await stuck.next();
    const at = Date.now();
    await stuck.end();
    expect(Date.now() - at).toBeGreaterThanOrEqual(900);
    expect(Date.now() - at).toBeLessThan(3000);
    await s.close();
  });

  test('close: a process that ignores SIGTERM is killed after the grace; calls after it fail', async () => {
    const child = fakeProcess(true);
    const client = new ScenarioClient(child, inProcess({ describe: () => ({ defaultFlow: 'main' }) }));
    await client.open(1000);
    expect((await client.describe(1000)).defaultFlow).toBe('main');
    const started = Date.now();
    await client.close(300);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    await expect(client.describe(1000)).rejects.toThrow(ScenarioClosed);
  });
});

describe('without a socket', () => {
  test("a program that isn't there: the start says so", async () => {
    const dir = tempDir('musher-scenario-');
    const s = new ScenarioSession({
      connect: () =>
        ScenarioClient.spawn({
          argv: ['./no-such-scenario'],
          cwd: dir,
          env: process.env,
          socketPath: join(dir, 's.sock'),
          settings: SETTINGS,
        }),
      timeout: 5,
    });
    await expect(s.open()).rejects.toThrow(/^scenario start: scenario exited \(.*ENOENT.*no-such-scenario/);
  });

  test('the settings: env vars the process reads at startup; no file for them', async () => {
    const dir = tempDir('musher-scenario-');
    const client = ScenarioClient.spawn({
      argv: [process.execPath, FIXTURE, 'settings'],
      cwd: dir,
      env: process.env,
      socketPath: join(dir, 's.sock'),
      settings: SETTINGS,
    });
    const closed = await client.closed;
    expect(closed.message).toStartWith('scenario exited (exit code 4): ');
    const read = JSON.parse(closed.message.slice(closed.message.indexOf('{'))) as unknown;
    expect(read).toEqual({ settings: SETTINGS });
    expect(readdirSync(dir)).toEqual([]);
  });

  test('a socket path longer than sun_path holds is refused before the start', () => {
    const socketPath = `/tmp/${'x'.repeat(MAX_SOCKET_PATH)}.sock`;
    expect(() =>
      ScenarioClient.spawn({ argv: ['true'], cwd: '/', env: process.env, socketPath, settings: SETTINGS }),
    ).toThrow(/longer than 103 bytes/);
  });
});

// --- a real process on its socket ---------------------------------------------------------------------------------

warnIfNoSockets('scenario_client.test.ts, the process on its socket');

/** A session over the fixture in `mode`; `clients` keeps every process it started. */
function session(mode: string, dir = tempDir('musher-scenario-'), timeout = 30) {
  const clients: ScenarioClient[] = [];
  let n = 0;
  const s = new ScenarioSession({
    connect: () => {
      const client = ScenarioClient.spawn({
        argv: [process.execPath, FIXTURE, mode],
        cwd: dir,
        env: { ...process.env, FIXTURE_DIR: dir },
        socketPath: join(dir, `s-${++n}.sock`),
        settings: SETTINGS,
        logPath: join(dir, 'agents.log'),
      });
      clients.push(client);
      return client;
    },
    timeout,
  });
  return { s, clients, dir };
}

describe.skipIf(!canListen)('a process on its socket', () => {
  test("describe, a session to the run's end; its output in the log; close: SIGTERM, the process ends, the socket is gone", async () => {
    const { s, clients, dir } = session('ok');
    await s.open();
    expect(existsSync(join(dir, 's-1.sock'))).toBe(true);
    const described = await s.describe();
    const flows = described.flows.map((f) => [f.name, f.start, f.nodes.map((n) => n.id)]);
    expect([described.defaultFlow, flows]).toEqual(['main', [['main', 'hello', ['hello']]]]);

    const run = await s.run(OPEN);
    const start = await run.next();
    expect(start.kind).toMatchObject({ case: 'checkpoint', value: { outcome: '', status: Status.NEXT, next: HELLO } });
    expect(dataOf(start)).toEqual({ request: 'x', mode: 'ok', params: { a: 1 }, dry_run: true });
    expect((await run.next()).kind).toMatchObject({ case: 'action', value: { action: { case: 'say' } } });
    run.result(SAY);
    const done = await run.next();
    expect(done.kind).toMatchObject({ case: 'checkpoint', value: { outcome: 'done', status: Status.DONE } });
    expect(dataOf(done)).toMatchObject({ said: 'hello', dry_run: true });
    await run.end();

    const client = clients[0] as ScenarioClient;
    await s.close();
    expect((await client.closed).message).toBe('scenario closed');
    expect(existsSync(join(dir, 'terminated'))).toBe(true);
    expect(existsSync(join(dir, 's-1.sock'))).toBe(false);
    const stamped = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d /;
    const logged = readFileSync(join(dir, 'agents.log'), 'utf8').split('\n');
    expect(logged.filter(Boolean).every((line) => stamped.test(line))).toBe(true);
    expect(logged.map((line) => line.replace(stamped, '').split('\t')[0]).sort()).toEqual([
      '',
      '[scenario] cancelled',
      '[scenario] ready',
      '[scenario] scenario process started',
      '[scenario] starting',
    ]);
  });

  test('a refusal before the first RunResponse says the method and the reason', async () => {
    const refusing = session('unknown-flow', undefined, 5).s;
    const refused = await refusing.run(OPEN);
    try {
      await expect(refused.next()).rejects.toThrow(
        new ScenarioError('scenario run: no flow main (ERROR_REASON_UNKNOWN_FLOW)'),
      );
      expect(refused.answered).toBe(false);
    } finally {
      await refused.end();
      await refusing.close();
    }
  });

  test("a node error after a RunResponse is the scenario's message (its status comes while musher's side is open)", async () => {
    // the turn's timer (5 s) under the test's timeout: a status that never arrives fails here as "no answer", not hangs
    const failing = session('node-error', undefined, 5).s;
    const run = await failing.run(OPEN);
    try {
      await run.next();
      // awaited as any caller does: Bun's expect(...).rejects on a still-pending read of a real socket never saw the
      // status arrive (the turn's timer fired instead), while a plain await gets it in milliseconds
      const error = await run.next().then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toEqual(new Error('the plan is empty'));
    } finally {
      await run.end();
      await failing.close();
    }
  });

  test('a crash: the session fails with how it ended and its output; the next one runs on a fresh process', async () => {
    const { s, clients } = session('crash-once');
    const run = await s.run(OPEN);
    expect((await run.next()).kind.case).toBe('checkpoint');
    expect((await run.next()).kind).toMatchObject({ case: 'action', value: { action: { case: 'say' } } });
    run.result(SAY);
    const crashed = run.next();
    await expect(crashed).rejects.toThrow(/^scenario run: scenario exited \(exit code 3\): /);
    await expect(crashed).rejects.toThrow('panic: boom');
    await run.end();
    const again = await s.run(RESUME);
    expect((await again.next()).kind).toMatchObject({ case: 'action', value: { action: { case: 'say' } } });
    await again.end();
    expect(clients.length).toBe(2);
    await s.close();
  });

  test('a turn past its time stops the process', async () => {
    const { s, clients } = session('hang', undefined, 1);
    const run = await s.run(OPEN);
    await run.next();
    await expect(run.next()).rejects.toThrow('scenario run: run: no answer in 1s — the scenario is stopped');
    expect((await (clients[0] as ScenarioClient).closed).message).toStartWith('run: no answer in 1s');
    await run.end();
    await s.close();
  });

  test("a process that never binds its socket is stopped at the start's deadline", async () => {
    const { s, dir } = session('silent', undefined, 1);
    await expect(s.open()).rejects.toThrow(
      `scenario start: no socket at ${join(dir, 's-1.sock')} in 1s — the scenario is stopped`,
    );
  });

  test('close: a process that ignores SIGTERM is killed after the grace', async () => {
    const dir = tempDir('musher-scenario-');
    const client = ScenarioClient.spawn({
      argv: [process.execPath, FIXTURE, 'stubborn'],
      cwd: dir,
      env: { ...process.env, FIXTURE_DIR: dir },
      socketPath: join(dir, 's.sock'),
      settings: SETTINGS,
    });
    await client.open(5000);
    const started = Date.now();
    await client.close(300);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(existsSync(join(dir, 'terminated'))).toBe(true);
    expect(existsSync(join(dir, 's.sock'))).toBe(false);
    await expect(client.describe(1000)).rejects.toThrow(ScenarioClosed);
  });
});

describe('Run runtime bootstrap', () => {
  const runtime = (endpoint: string): RunResponseInit => ({
    kind: {
      case: 'runtime',
      value: {
        env: { SERVICE_ENDPOINT: endpoint },
        secret: { SERVICE_AUTH: 'runtime-secret' },
      },
    },
  });

  test('describe stays pure; concurrent startup consumers share one stream and preserve its first checkpoint', async () => {
    let runs = 0;
    let finish: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const accepted: string[] = [];
    const { s } = inProcessSession({
      describe: () => ({ defaultFlow: 'main', flows: [] }),
      run: async function* (requests) {
        await opened(requests);
        runs++;
        await ready;
        yield runtime('host:123');
        yield START;
        yield say('hello');
      },
    });
    let run: RunSession | null = null;
    const binding = await s.bind((env) => {
      accepted.push(env.secret.SERVICE_AUTH!);
    });
    try {
      await s.describe();
      expect(runs).toBe(0);
      const waiting = binding.runtimeEnvironment();
      run = await binding.run(OPEN);
      const checkpoint = run.next();
      finish();
      expect(await waiting).toEqual({
        env: { SERVICE_ENDPOINT: 'host:123' },
        secret: { SERVICE_AUTH: 'runtime-secret' },
      });
      expect((await checkpoint).kind.case).toBe('checkpoint');
      expect((await run.next()).kind.case).toBe('action');
      expect(accepted).toEqual(['runtime-secret']);
      expect(runs).toBe(1);
    } finally {
      await run?.end();
      binding.release();
      await s.close();
    }
  });

  test('start and resume reject a missing runtime before processing any checkpoint or action', async () => {
    for (const [open, first] of [
      [OPEN, START],
      [RESUME, say('legacy')],
    ] as const) {
      const { s } = inProcessSession({
        run: async function* (requests) {
          await opened(requests);
          yield first;
          yield DONE;
        },
      });
      const run = await s.run(open);
      try {
        await expect(run.runtimeEnvironment()).rejects.toThrow('expected runtime as the first response');
        await expect(run.next()).rejects.toThrow('expected runtime as the first response');
        expect(run.answered).toBe(false);
      } finally {
        await run.end();
        await s.close();
      }
    }
  });

  test('runtime is allowed only once, before action/checkpoint', async () => {
    const { s } = inProcessSession({
      run: async function* (requests) {
        await opened(requests);
        yield runtime('first');
        yield START;
        yield runtime('second');
      },
    });
    const run = await s.run(OPEN);
    try {
      await run.next();
      await expect(run.next()).rejects.toThrow('runtime must be the first response only');
    } finally {
      await run.end();
      await s.close();
    }
  });

  test('startup errors and timeout never produce a successful empty environment', async () => {
    const { s } = inProcessSession({
      run: (requests) => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            await opened(requests);
            throw new ConnectError('runtime unavailable', Code.Unavailable);
          },
        }),
      }),
    });
    const run = await s.run(OPEN);
    try {
      await expect(run.runtimeEnvironment()).rejects.toThrow('runtime unavailable');
    } finally {
      await run.end();
      await s.close();
    }
    const hung = inProcessSession(
      {
        run: (requests, context) => ({
          [Symbol.asyncIterator]: () => ({
            next: async (): Promise<IteratorResult<RunResponseInit>> => {
              await opened(requests);
              if (!context.signal.aborted)
                await new Promise<void>((resolve) =>
                  context.signal.addEventListener('abort', () => resolve(), { once: true }),
                );
              return { done: true, value: undefined };
            },
          }),
        }),
      },
      { timeout: 0.02 },
    );
    const waiting = await hung.s.run(OPEN);
    try {
      await expect(waiting.runtimeEnvironment()).rejects.toThrow();
      expect(hung.client.alive).toBe(false);
    } finally {
      await waiting.end();
      await hung.s.close();
    }
  });

  test('each Run stream receives fresh environment and released bindings cannot reuse it', async () => {
    let runs = 0;
    const { s } = inProcessSession({
      run: async function* (requests) {
        await opened(requests);
        yield runtime(`endpoint-${++runs}`);
        yield START;
      },
    });
    try {
      for (let index = 1; index <= 2; index++) {
        const binding = await s.bind();
        const run = await binding.run(OPEN);
        expect((await binding.runtimeEnvironment()).env.SERVICE_ENDPOINT).toBe(`endpoint-${index}`);
        await run.end();
        binding.release();
        await expect(binding.runtimeEnvironment()).rejects.toThrow('session is closed');
        await expect(binding.run(OPEN)).rejects.toThrow('session is closed');
      }
      const unused = await s.bind();
      const waiting = unused.runtimeEnvironment();
      unused.release();
      await expect(waiting).rejects.toThrow('session is closed');
    } finally {
      await s.close();
    }
  });
});

test('scenario raw logs and exit tails use secrets registered after the process started', async () => {
  const redactor = new Redactor();
  const lines: string[] = [];
  const child = fakeProcess();
  const socket = inProcess({});
  const client = new ScenarioClient(child, socket, {
    redact: (line) => redactor.text(line),
    onOutput: (line) => lines.push(line),
  });
  redactor.add(['dynamic-private-value']);
  if (!(child.stdout instanceof PassThrough)) throw new Error('expected test stdout');
  child.stdout.write('token=dynamic-');
  child.stdout.write('private-value\n');
  await Bun.sleep(0);
  child.kill('SIGTERM');
  const failure = await client.closed;
  expect(lines.join('\n')).not.toContain('dynamic-private-value');
  expect(lines.join('\n')).toContain('•••');
  expect(failure.message).not.toContain('dynamic-private-value');
  await client.close();
});
