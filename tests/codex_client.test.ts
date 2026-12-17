/** The JSON-RPC client of `codex app-server`: requests and answers, notifications, the server's requests, a dying process. */

import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { expect, test } from 'bun:test';
import {
  CodexClient,
  CodexClosed,
  CodexRpcError,
  decline,
  type CodexTransport,
} from '../src/provider/openai/codex_client.ts';
import type { ServerRequest } from '../src/provider/openai/codex_protocol/ServerRequest.ts';
import { CODEX_PROTOCOL_VERSION } from '../src/provider/openai/protocol_version.ts';

type Line = Record<string, unknown>;

/** The server's end of a fake process: what the client wrote, and a way to answer. */
function pipe() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exit!: (how: string) => void;
  const exited = new Promise<string>((resolve) => (exit = resolve));
  const received: Line[] = [];
  const signals: string[] = [];
  const waiters: (() => void)[] = [];
  createInterface({ input: stdin }).on('line', (line) => {
    received.push(JSON.parse(line) as Line);
    for (const wake of waiters.splice(0)) wake();
  });
  const transport: CodexTransport = { stdin, stdout, stderr, exited, kill: (signal) => signals.push(signal) };
  return {
    transport,
    received,
    signals,
    say: (message: Line) => stdout.write(`${JSON.stringify(message)}\n`),
    raw: (line: string) => stdout.write(`${line}\n`),
    /** The client's `n`-th line, once written. */
    async line(n: number): Promise<Line> {
      while (received.length <= n) await new Promise<void>((resolve) => waiters.push(resolve));
      return received[n] as Line;
    },
    die(how: string, complaint = '') {
      if (complaint) stderr.write(`${complaint}\n`);
      stderr.end();
      stdout.end();
      setImmediate(() => exit(how));
    },
  };
}

test('answers find their requests by id, in any order; an error answer rejects', async () => {
  const server = pipe();
  const client = new CodexClient(server.transport);
  const init = client.request('initialize', {
    clientInfo: { name: 'musher', title: null, version: '1' },
    capabilities: null,
  });
  const turn = client.request('turn/interrupt', { threadId: 'th', turnId: 'u' });
  const first = await server.line(0);
  const second = await server.line(1);
  expect([first.method, first.id, second.method, second.id]).toEqual(['initialize', 1, 'turn/interrupt', 2]);
  expect(first.params).toEqual({ clientInfo: { name: 'musher', title: null, version: '1' }, capabilities: null });
  expect('jsonrpc' in first).toBe(false); // the app-server's dialect

  server.say({ id: 2, error: { code: -32600, message: 'no active turn' } });
  const userAgent = 'codex/' + CODEX_PROTOCOL_VERSION;
  server.say({ id: 1, result: { userAgent } });
  await expect(turn).rejects.toThrow(new CodexRpcError('turn/interrupt', -32600, 'no active turn'));
  expect((await init) as unknown).toEqual({ userAgent });
  client.notify('initialized');
  expect(await server.line(2)).toEqual({ method: 'initialized' });
});

test('notifications stream in order and end with the process', async () => {
  const server = pipe();
  const client = new CodexClient(server.transport);
  server.say({ method: 'turn/started', params: { threadId: 'th' } });
  server.say({ method: 'item/agentMessage/delta', params: { threadId: 'th', itemId: 'm', delta: 'hi' } });
  server.say({ method: 'thread/started' }); // no params: an empty object
  server.die('exit code 0');
  const seen: unknown[] = [];
  for await (const n of client.notifications) seen.push([n.method, Object.keys(n.params)]);
  expect(seen).toEqual([
    ['turn/started', ['threadId']],
    ['item/agentMessage/delta', ['threadId', 'itemId', 'delta']],
    ['thread/started', []],
  ]);
});

test("the server's requests are answered: approvals declined, the rest refused", async () => {
  const server = pipe();
  new CodexClient(server.transport);
  server.say({ id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 'th', itemId: 'c' } });
  server.say({ id: 'x', method: 'execCommandApproval', params: {} });
  server.say({ id: 8, method: 'item/tool/requestUserInput', params: {} });
  server.say({ id: 9, method: 'something/new', params: {} });
  expect(await server.line(0)).toEqual({ id: 7, result: { decision: 'decline' } });
  expect(await server.line(1)).toEqual({
    id: 'x',
    result: { decision: { denied: { rejection: 'musher runs agents with approvals off' } } },
  });
  expect(await server.line(2)).toMatchObject({ id: 8, error: { code: -32601 } });
  expect(await server.line(3)).toEqual({
    id: 9,
    error: { code: -32601, message: 'musher answers no something/new requests' },
  });
  expect(decline({ method: 'item/fileChange/requestApproval', id: 1, params: {} } as unknown as ServerRequest)).toEqual(
    {
      result: { decision: 'decline' },
    },
  );
});

test('a dying process fails what is pending, with its stderr', async () => {
  const server = pipe();
  const client = new CodexClient(server.transport);
  const pending = client.request('thread/start', {});
  await server.line(0);
  server.die('exit code 1', 'Error: not logged in');
  await expect(pending).rejects.toThrow(CodexClosed);
  await expect(pending).rejects.toThrow('codex app-server exited (exit code 1): Error: not logged in');
  await expect(client.request('thread/start', {})).rejects.toThrow('not logged in'); // nothing more goes out
  expect((await client.closed).message).toContain('not logged in');
});

test("a line that isn't JSON ends the conversation", async () => {
  const server = pipe();
  const client = new CodexClient(server.transport);
  const pending = client.request('thread/start', {});
  server.say({ ok: 1 });
  server.raw('WARNING: something');
  await expect(pending).rejects.toThrow('codex app-server: not JSON: WARNING: something');
  expect(server.signals).toEqual(['SIGTERM']);
});

test('U+2028 and U+2029 inside a JSON string stay in its line', async () => {
  const server = pipe();
  const client = new CodexClient(server.transport);
  const pending = client.request('thread/start', {});
  await server.line(0);
  const text = 'Trade Start End';
  const line = JSON.stringify({ id: 1, result: { text } });
  expect(line).toContain(' '); // JSON leaves them raw, as the app-server writes them
  server.raw(line);
  expect((await pending) as unknown).toEqual({ text });
  expect(server.signals).toEqual([]);
});

test("close ends stdin, terminates, and kills what doesn't go", async () => {
  const server = pipe();
  const client = new CodexClient(server.transport);
  const pending = client.request('thread/start', {});
  pending.catch(() => undefined); // rejected by close, checked after it
  expect(await client.close(10)).toBe('unresponsive');
  await expect(pending).rejects.toThrow('codex app-server closed');
  expect(server.signals).toEqual(['SIGTERM', 'SIGKILL']);
  expect(server.transport.stdin.writableEnded).toBe(true);
});

test('broken stdin and an unsuccessful SIGTERM still lead to SIGKILL', async () => {
  const server = pipe();
  server.transport.stdin.end = () => {
    throw new Error('broken pipe');
  };
  server.transport.kill = (signal) => {
    server.signals.push(signal);
    if (signal === 'SIGTERM') throw new Error('failed to terminate');
    server.die('killed');
  };
  const client = new CodexClient(server.transport);
  expect(await client.close(100, true)).toBe('sigkill');
  expect(server.signals).toEqual(['SIGTERM', 'SIGKILL']);
});

test('normal EOF shutdown waits for the process and sends no cancellation signal', async () => {
  const server = pipe();
  server.transport.stdin.once('end', () => server.die('exit code 0'));
  const client = new CodexClient(server.transport);
  expect(await client.close(100)).toBe('eof');
  expect(server.signals).toEqual([]);
  expect(await client.close(100)).toBe('eof');
  expect(server.signals).toEqual([]);
});

test('forced cancellation terminates immediately, then waits for exit', async () => {
  const server = pipe();
  server.transport.kill = (signal) => {
    server.signals.push(signal);
    server.die('killed by ' + signal, 'error: context canceled');
  };
  const client = new CodexClient(server.transport);
  expect(await client.close(100, true)).toBe('sigterm');
  expect(server.signals).toEqual(['SIGTERM']);
});

test('a real process: spawned with its environment, its exit code reported', async () => {
  const script = `
    process.stdin.once("data", (d) => {
      const m = JSON.parse(String(d).split("\\n")[0]);
      process.stdout.write(JSON.stringify({ id: m.id, result: { secret: process.env.FAKE_SECRET } }) + "\\n");
      process.stderr.write("bye\\n");
      setTimeout(() => process.exit(3), 20);
    });`;
  const client = CodexClient.spawn([process.execPath, '-e', script], { ...process.env, FAKE_SECRET: 's' });
  expect((await client.request('thread/start', {})) as unknown).toEqual({ secret: 's' });
  expect((await client.closed).message).toBe('codex app-server exited (exit code 3): bye');
});

test("a command that doesn't exist fails the requests with why", async () => {
  const client = CodexClient.spawn(['/nonexistent/codex-musher-test'], {});
  await expect(client.request('thread/start', {})).rejects.toThrow(/ENOENT/);
});
