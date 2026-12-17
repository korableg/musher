/**
 * A JSON-RPC client for `codex app-server` over the stdio of a process (the agent's `sbx exec -i … codex
 * app-server --listen stdio://`): one JSON message per line, no `"jsonrpc"` field (the app-server's dialect). Typed
 * with the protocol the app-server generates (`codex app-server generate-ts`, in `./codex_protocol`).
 *
 * Requests get numeric ids and settle with their response; notifications come as an async stream; the server's own
 * requests (approvals, user input, tool calls) are answered by `answer` — musher's agents run with approvals off, so
 * the default declines whatever still asks. When the process goes, the pending requests fail with `CodexClosed`
 * carrying the tail of its stderr (a missing login says so there) and the notification stream ends.
 */

import { errorMessage } from '../../core/errors.ts';
import { exitsWithin, readLines, spawnStdio, StderrTail, type StdioTransport } from '../../core/process.ts';
import { EventQueue } from '../../core/queue.ts';
import type { ClientNotification } from './codex_protocol/ClientNotification.ts';
import type { ClientRequest } from './codex_protocol/ClientRequest.ts';
import type { InitializeResponse } from './codex_protocol/InitializeResponse.ts';
import type { RequestId } from './codex_protocol/RequestId.ts';
import type { ServerNotification } from './codex_protocol/ServerNotification.ts';
import type { ServerRequest } from './codex_protocol/ServerRequest.ts';
import type {
  SkillsExtraRootsSetResponse,
  SkillsListResponse,
  ThreadResumeResponse,
  ThreadStartResponse,
  TurnInterruptResponse,
  TurnStartResponse,
} from './codex_protocol/v2/index.ts';

/** The responses of the requests musher sends (the generated protocol has no method → response map). */
interface Responses {
  initialize: InitializeResponse;
  'skills/extraRoots/set': SkillsExtraRootsSetResponse;
  'skills/list': SkillsListResponse;
  'thread/start': ThreadStartResponse;
  'thread/resume': ThreadResumeResponse;
  'turn/start': TurnStartResponse;
  'turn/interrupt': TurnInterruptResponse;
}
type Method = keyof Responses & ClientRequest['method'];
type ParamsOf<M extends ClientRequest['method']> = Extract<ClientRequest, { method: M }>['params'];

export type CodexTransport = StdioTransport;

export function spawnTransport(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): CodexTransport {
  const [command, ...args] = argv;
  if (command === undefined) throw new Error('codex app-server: empty command line');
  return spawnStdio(command, args, { env });
}

/** The answer to a server request: its result, or a JSON-RPC error. */
type RpcAnswer = { result: unknown } | { error: { code: number; message: string } };

const RPC_METHOD_NOT_FOUND = -32601;
const RPC_INTERNAL_ERROR = -32603;
/** JSON-RPC's implementation-defined server error: an error answer that names no code gets it. */
const RPC_SERVER_ERROR = -32000;

/**
 * What musher answers the app-server's requests: approvals are declined (Codex's own approvals are off,
 * `approvalPolicy: "never"` — the sandbox is the isolation), nobody is there to answer the user, and musher offers
 * no tools, tokens or attestation of its own.
 */
export function decline(request: ServerRequest): RpcAnswer {
  const refused = (what: string): RpcAnswer => ({
    error: { code: RPC_METHOD_NOT_FOUND, message: `musher answers no ${what}` },
  });
  switch (request.method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { result: { decision: 'decline' } };
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { result: { decision: { denied: { rejection: 'musher runs agents with approvals off' } } } };
    case 'mcpServer/elicitation/request':
      return { result: { action: 'decline', content: null, _meta: null } };
    case 'item/permissions/requestApproval':
      return refused('permission requests');
    case 'item/tool/requestUserInput':
      return refused('user input: nobody is there');
    case 'item/tool/call':
      return refused('dynamic tool calls');
    case 'account/chatgptAuthTokens/refresh':
      return refused('auth token refreshes');
    case 'attestation/generate':
      return refused('attestation');
    default:
      return refused(`${(request as { method: string }).method} requests`);
  }
}

/** The app-server answered a request with a JSON-RPC error. */
export class CodexRpcError extends Error {
  override name = 'CodexRpcError';
  constructor(
    readonly method: string,
    readonly code: number,
    detail: string,
  ) {
    super(`${method}: ${detail}`);
  }
}

/** The process went (or the client was closed) before the answer came. */
export class CodexClosed extends Error {
  override name = 'CodexClosed';
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface CodexClientOptions {
  /** What a server request gets; default `decline`. */
  answer?: (request: ServerRequest) => RpcAnswer;
  redact?: (line: string) => string;
  onStderr?: ((line: string) => void) | undefined;
}

export class CodexClient {
  /** The server's notifications in arrival order; ends when the process goes. */
  readonly notifications = new EventQueue<ServerNotification>();
  /** Settles (never rejects) once the process is gone, with why. */
  readonly closed: Promise<CodexClosed>;
  private readonly pending = new Map<RequestId, Pending>();
  private readonly redact: (line: string) => string;
  private readonly stderr = new StderrTail();
  private readonly answer: (request: ServerRequest) => RpcAnswer;
  private nextId = 1;
  private failure: CodexClosed | null = null;
  private closing = false;
  private closingWork: Promise<string> | null = null;

  constructor(
    private readonly transport: CodexTransport,
    opts: CodexClientOptions = {},
  ) {
    this.answer = opts.answer ?? decline;
    this.redact = opts.redact ?? ((line) => line);
    transport.stdin.on('error', () => undefined); // EPIPE once the process is gone: `exited` tells why
    if (transport.stderr !== null) {
      readLines(transport.stderr, (line) => {
        opts.onStderr?.(line);
        this.stderr.push(this.redact(line));
      });
    }
    readLines(transport.stdout, (line) => this.receive(line));
    this.closed = transport.exited.then((how) => {
      const why = this.closing ? 'codex app-server closed' : `codex app-server exited (${how})${this.stderr.tail()}`;
      this.fail(new CodexClosed(why));
      return this.failure ?? new CodexClosed('codex app-server closed');
    });
  }

  /** Spawns `argv` (the agent's `sbx exec -i … codex app-server`) with `env` as its environment. */
  static spawn(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): CodexClient {
    return new CodexClient(spawnTransport(argv, env));
  }

  request<M extends Method>(method: M, params: ParamsOf<M>): Promise<Responses[M]> {
    if (this.failure !== null) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise<Responses[M]>((resolve, reject) => {
      this.pending.set(id, { method, resolve: (value) => resolve(value as Responses[M]), reject });
      this.write({ id, method, params });
    });
  }

  notify(method: ClientNotification['method']): void {
    if (this.failure === null) this.write({ method });
  }

  get failureReason(): CodexClosed | null {
    return this.failure;
  }

  /** EOF first, then bounded TERM/KILL escalation; cancellation may skip the EOF wait. */
  close(grace = 2000, force = false): Promise<string> {
    this.closingWork ??= this.closeProcess(grace, force);
    return this.closingWork;
  }

  private async closeProcess(grace: number, force: boolean): Promise<string> {
    this.closing = true;
    this.fail(new CodexClosed('codex app-server closed'));
    try {
      this.transport.stdin.end();
      if (!force && (await exitsWithin(this.transport.exited, grace))) return 'eof';
    } catch {
      // A broken pipe does not establish that the process is gone.
    }
    try {
      this.transport.kill('SIGTERM');
      if (await exitsWithin(this.transport.exited, grace)) return 'sigterm';
    } catch {
      // A failed graceful shutdown still needs the final kill attempt.
    }
    this.transport.kill('SIGKILL');
    return (await exitsWithin(this.transport.exited, grace)) ? 'sigkill' : 'unresponsive';
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.protocolError(`not JSON: ${this.redact(line).slice(0, 200)}`);
      return;
    }
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      this.protocolError(`not a JSON-RPC message: ${this.redact(line).slice(0, 200)}`);
      return;
    }
    const m = message as Record<string, unknown>;
    if (typeof m.method !== 'string') return this.settle(m);
    if ('id' in m) return this.serve(m as unknown as ServerRequest);
    const params = typeof m.params === 'object' && m.params !== null && !Array.isArray(m.params) ? m.params : {};
    this.notifications.push({ method: m.method, params } as unknown as ServerNotification);
  }

  private serve(request: ServerRequest): void {
    let answer: RpcAnswer;
    try {
      answer = this.answer(request);
    } catch (error) {
      answer = { error: { code: RPC_INTERNAL_ERROR, message: errorMessage(error) } };
    }
    this.write({ id: request.id, ...answer });
  }

  private settle(message: Record<string, unknown>): void {
    const id = message.id;
    if (typeof id !== 'string' && typeof id !== 'number') return;
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    const error = message.error;
    if (error === undefined) {
      pending.resolve(message.result);
      return;
    }
    const e = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {};
    const code = typeof e.code === 'number' ? e.code : RPC_SERVER_ERROR;
    const detail = typeof e.message === 'string' ? e.message : JSON.stringify(error);
    pending.reject(new CodexRpcError(pending.method, code, detail));
  }

  /** A line the client can't read: the conversation is broken, so it ends here. */
  private protocolError(detail: string): void {
    this.fail(new CodexClosed(`codex app-server: ${detail}`));
    this.transport.kill('SIGTERM');
  }

  private fail(error: CodexClosed): void {
    if (this.failure === null) this.failure = error;
    for (const pending of this.pending.values()) pending.reject(this.failure);
    this.pending.clear();
    this.notifications.close();
  }

  private write(message: {
    id?: RequestId;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: unknown;
  }): void {
    this.transport.stdin.write(`${JSON.stringify(message)}\n`);
  }
}
