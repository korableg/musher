/** A toy scenario's surroundings for engine tests: settings, the store, the dry-run provider, recorded events. */

import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MusherConfig, resolveConfig } from '../src/config/model.ts';
import { settingsOf, type Settings } from '../src/config/settings.ts';
import type { FlowEvent } from '../src/core/events.ts';
import { Executor, type ExecutorOptions, type RunEnd } from '../src/engine/executor.ts';
import { MemoryStore } from '../src/engine/memory_store.ts';
import { SqliteStore } from '../src/engine/sqlite_store.ts';
import { type Store } from '../src/engine/store.ts';
import type { Answer } from '../src/flow/form.ts';
import type { AgentReply } from '../src/flow/node.ts';
import type { Launch } from '../src/provider/base.ts';
import { DryRunProvider, type DryRunScript } from '../src/provider/dry_run.ts';
import { ProviderRunner, type AgentInvocation, type AgentRunner } from '../src/provider/runner.ts';
import type { ScenarioSession } from '../src/scenario/session.ts';
import { stateOf } from './fake_scenario.ts';

export function tempDir(prefix = 'musher-test-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix))); // macOS: /tmp is /private/tmp
}

/** A PNG's first bytes — what tells it and its size in pixels: an image for the attachments' tests. */
export function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  b.writeUInt32BE(0x89504e47, 0);
  b.writeUInt32BE(0x0d0a1a0a, 4);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

export interface ToyOptions {
  params?: Record<string, unknown>;
  script?: DryRunScript;
  dryRun?: boolean;
  skip?: string[];
  dir?: string;
  store?: StoreKind;
}

export type StoreKind = 'memory' | 'sqlite';
export const STORES: readonly StoreKind[] = ['memory', 'sqlite'];

/** Records what the engine asks of agents, around the dry-run provider; `before` runs before each call. */
export class Recording implements AgentRunner {
  readonly calls: AgentInvocation<unknown>[] = [];
  before?: (call: AgentInvocation<unknown>) => void;

  constructor(private readonly inner: AgentRunner) {}

  run<T>(call: AgentInvocation<T>, onSession: (tagged: string) => void): Promise<AgentReply<T>> {
    this.calls.push(call as AgentInvocation<unknown>);
    this.before?.(call as AgentInvocation<unknown>);
    return this.inner.run(call, onSession);
  }

  async sandboxLaunch(_cwd: string, env: Readonly<Record<string, string>>, signal: AbortSignal): Promise<Launch> {
    signal.throwIfAborted();
    return { name: 'toy-sandbox', argv: (args) => [...args], env };
  }

  prompts(node: string): string[] {
    return this.calls.filter((c) => c.node === node).map((c) => c.prompt);
  }
}

export interface Toy {
  dir: string;
  settings: Settings;
  store: Store;
  events: FlowEvent[];
  runner: Recording;
  /** The executor of a flow of the scenario of `session`. */
  executor(flow: string, session: ScenarioSession, extra?: Partial<ExecutorOptions>): Executor;
}

export function toy(opts: ToyOptions = {}): Toy {
  const dir = opts.dir ?? tempDir();
  const config = resolveConfig(MusherConfig.parse({ params: opts.params ?? {} }), dir);
  const settings = settingsOf(config, { dryRun: opts.dryRun ?? true, skip: opts.skip }, join(dir, 'state'));
  const store: Store = opts.store === 'sqlite' ? SqliteStore.open(settings.stateDir) : new MemoryStore();
  const events: FlowEvent[] = [];
  const sink = (event: FlowEvent) => events.push(event);
  const provider = new DryRunProvider(opts.script ?? {});
  const runner = new Recording(new ProviderRunner(() => provider, sink));
  return {
    dir,
    settings,
    store,
    events,
    runner,
    executor: (flow, session, extra = {}) =>
      new Executor(flow, session, { settings, store, runner, sink, commands: opts.script?.commands ?? {}, ...extra }),
  };
}

/** Starts a run and answers its forms in order; the end, the nodes that ran (committed, not skipped), the fake's state. */
export async function drive<S = Record<string, unknown>>(
  t: Toy,
  executor: Executor,
  answers: Answer[] = [],
  input: { request?: string; repo?: string } = {},
): Promise<{ end: RunEnd; ran: string[]; state: S; asked: RunEnd[] }> {
  const from = t.events.length;
  const asked: RunEnd[] = [];
  let end = await executor.start({ request: input.request ?? 'x', repo: input.repo ?? t.dir });
  const queue = [...answers];
  while (end.status === 'waiting' && queue.length) {
    asked.push(end);
    end = await executor.resume(end.run, queue.shift());
  }
  return { end, ran: ran(t.events.slice(from)), state: stateOf<S>(t.store.lastCheckpoint(end.run)), asked };
}

function ran(events: FlowEvent[]): string[] {
  return events.flatMap((e) => (e.kind === 'node_finished' && !e.skipped ? [e.node] : []));
}
