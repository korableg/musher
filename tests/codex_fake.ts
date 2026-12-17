/**
 * A scripted `codex app-server` for the provider's tests, in process: each spawn is a fake process on a pair of
 * streams, speaking the app-server's JSON-RPC. The turns are played in order across processes (a dialog's turns run
 * in processes of their own); what the client sent is recorded.
 */

import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { CodexTransport } from '../src/provider/openai/codex_client.ts';
import type { SkillMetadata, ThreadItem, Turn } from '../src/provider/openai/codex_protocol/v2/index.ts';
import { CODEX_PROTOCOL_VERSION } from '../src/provider/openai/protocol_version.ts';

interface FakeOptions {
  noReply?: 'initialize' | 'thread/start' | 'turn/start' | 'turn/interrupt';
  userAgent?: string;
}

type ListedSkill = Pick<SkillMetadata, 'name' | 'path' | 'enabled'>;

type Message = {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};

/** One step of a turn: a notification (`turn/completed` ends the turn), or what the fake does meanwhile. */
export type Step =
  | { method: string; params: Record<string, unknown> }
  | { hold: true } // waits for `turn/interrupt`, then the turn completes as interrupted
  | { hang: true } // never goes on
  | { die: string; code?: number } // stderr, then the process exits
  | { ask: string; params?: Record<string, unknown> }; // a server request; waits for the answer

export const HOLD: Step = { hold: true };
export const HANG: Step = { hang: true };

const IDS = { threadId: 'th-1', turnId: 'u1' };

export function started(item: Record<string, unknown>): Step {
  return { method: 'item/started', params: { ...IDS, startedAtMs: 0, item } };
}

export function completed(item: Record<string, unknown>): Step {
  return { method: 'item/completed', params: { ...IDS, completedAtMs: 0, item } };
}

type AgentMessage = Extract<ThreadItem, { type: 'agentMessage' }>;

export function message(text: string, id = 'm1', phase: AgentMessage['phase'] = 'final_answer'): AgentMessage {
  return {
    type: 'agentMessage',
    id,
    text,
    phase,
    memoryCitation: null,
    delivery: null,
    questions: null,
    moderation: null,
  };
}

export function command(status: string, output = ''): Record<string, unknown> {
  return {
    type: 'commandExecution',
    id: 'c1',
    command: 'git  diff',
    commandActions: [],
    cwd: '/r',
    status,
    aggregatedOutput: output,
  };
}

export function delta(itemId: string, piece: string, method = 'item/agentMessage/delta'): Step {
  return { method, params: { ...IDS, itemId, delta: piece, summaryIndex: 0 } };
}

export function turn(status: Turn['status'], error: string | null = null): Turn {
  return {
    id: IDS.turnId,
    clientTurnId: null,
    rootTurnId: IDS.turnId,
    items: [],
    itemsView: 'full',
    status,
    error: error ? { message: error, codexErrorInfo: null, additionalDetails: null, misalignment: null } : null,
    startedAt: null,
    completedAt: null,
    durationMs: null,
  };
}

export function turnDone(status: Turn['status'] = 'completed', error: string | null = null): Step {
  return { method: 'turn/completed', params: { threadId: IDS.threadId, turn: turn(status, error) } };
}

class FakeProcess {
  readonly received: Message[] = [];
  readonly answers = new Map<string | number, Message>(); // the client's answers to server requests
  readonly signals: string[] = [];
  readonly transport: CodexTransport;
  private readonly toServer = new PassThrough();
  private readonly toClient = new PassThrough();
  private readonly stderr = new PassThrough();
  private exit!: (how: string) => void;
  private interrupt = Promise.withResolvers<void>(); // `turn/interrupt` came
  private answered = new Map<string | number, () => void>();
  private gone = false;
  private thread = 'th-1';

  constructor(
    readonly argv: readonly string[],
    readonly env: Readonly<Record<string, string | undefined>>,
    private readonly nextTurn: () => Step[],
    private readonly skills: readonly ListedSkill[],
    private readonly options: FakeOptions,
    private readonly model = 'gpt-6.1-sol-2026-09',
  ) {
    const exited = new Promise<string>((resolve) => (this.exit = resolve));
    this.transport = {
      stdin: this.toServer,
      stdout: this.toClient,
      stderr: this.stderr,
      exited,
      kill: (signal) => {
        this.signals.push(signal);
        this.end(`killed by ${signal}`);
      },
    };
    createInterface({ input: this.toServer }).on('line', (line) => this.receive(JSON.parse(line) as Message));
    this.toServer.once('end', () => this.end());
  }

  get requests(): Message[] {
    return this.received.filter((m) => m.method !== undefined);
  }

  /** The process exits by itself. */
  end(how = 'exit code 0', stderr = ''): void {
    if (this.gone) return;
    this.gone = true;
    if (stderr) this.stderr.write(`${stderr}\n`);
    this.stderr.end();
    this.toClient.end();
    setImmediate(() => this.exit(how));
  }

  private send(message: Message): void {
    if (!this.gone) this.toClient.write(`${JSON.stringify(message)}\n`);
  }

  private receive(m: Message): void {
    this.received.push(m);
    if (m.method === undefined) {
      if (m.id !== undefined) {
        this.answers.set(m.id, m);
        this.answered.get(m.id)?.();
      }
      return;
    }
    if (m.id === undefined) return; // `initialized`
    if (m.method === this.options.noReply && m.method !== 'turn/interrupt') return;
    const id = m.id;
    const params = m.params ?? {};
    switch (m.method) {
      case 'initialize':
        return this.send({
          id,
          result: {
            userAgent: this.options.userAgent ?? 'codex/' + CODEX_PROTOCOL_VERSION,
            codexHome: '/h',
            platformFamily: 'unix',
            platformOs: 'linux',
          },
        });
      case 'skills/extraRoots/set':
        return this.send({ id, result: {} });
      case 'skills/list':
        return this.send({
          id,
          result: { data: [{ cwd: (params.cwds as string[])[0], skills: this.skills, errors: [] }] },
        });
      case 'thread/start':
      case 'thread/resume':
        this.thread = typeof params.threadId === 'string' ? params.threadId : 'th-1';
        return this.send({ id, result: { thread: { id: this.thread }, model: this.model, reasoningEffort: null } });
      case 'turn/start':
        this.send({ id, result: { turn: turn('inProgress') } });
        void this.play(this.nextTurn());
        return;
      case 'turn/interrupt':
        if (m.method !== this.options.noReply) this.send({ id, result: {} });
        this.interrupt.resolve();
        return;
      default:
        return this.send({ id, error: { code: -32601, message: `unknown method ${m.method}` } });
    }
  }

  private async play(steps: Step[]): Promise<void> {
    let ask = 1000;
    for (const step of steps) {
      await new Promise((resolve) => setImmediate(resolve));
      if ('hold' in step) {
        await this.interrupt.promise;
        this.send(this.retarget(turnDone('interrupted')));
      } else if ('hang' in step) {
        return;
      } else if ('die' in step) {
        this.end(`exit code ${step.code ?? 1}`, step.die);
        return;
      } else if ('ask' in step) {
        const id = ask++;
        const answered = new Promise<void>((resolve) => this.answered.set(id, resolve));
        this.send({ id, method: step.ask, params: step.params ?? {} });
        await answered;
      } else {
        this.send(this.retarget(step));
      }
    }
  }

  /** Notifications name the thread the process opened. */
  private retarget(step: Step): Message {
    if (!('method' in step)) throw new Error('not a notification');
    return { method: step.method, params: { ...step.params, threadId: this.thread } };
  }
}

/** The fake runtime: `spawn` for `OpenAIProvider`, the turns played in order (the last one repeats). */
export class FakeCodex {
  readonly processes: FakeProcess[] = [];
  private played = 0;

  constructor(
    private readonly turns: Step[][],
    private readonly skills: readonly ListedSkill[] = [],
    private readonly options: FakeOptions = {},
  ) {}

  readonly spawn = (argv: readonly string[], env: Readonly<Record<string, string | undefined>>): CodexTransport => {
    const process = new FakeProcess(
      argv,
      env,
      () => this.turns[Math.min(this.played++, this.turns.length - 1)] ?? [],
      this.skills,
      this.options,
    );
    this.processes.push(process);
    return process.transport;
  };

  /** Every request the client sent, across processes: `[method, params]`. */
  get calls(): [string, Record<string, unknown>][] {
    return this.processes.flatMap((p) =>
      p.requests.map((m): [string, Record<string, unknown>] => [m.method ?? '', m.params ?? {}]),
    );
  }

  params(method: string, nth = 0): Record<string, unknown> {
    const found = this.calls.filter(([m]) => m === method)[nth];
    if (found === undefined) throw new Error(`no ${method} #${nth}`);
    return found[1];
  }
}
