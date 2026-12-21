/**
 * The engine API on the SQLite store: start/resume streams, status, keys, discard, loading the scenario, and recovery
 * across "processes".
 */

import { existsSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { describe, expect, spyOn, test } from 'bun:test';
import { MusherConfig, resolveConfig } from '../src/config/model.ts';
import { settingsOf } from '../src/config/settings.ts';
import { Info, type FlowEvent, type RunEvent } from '../src/core/events.ts';
import { deferred } from '../src/core/queue.ts';
import { Engine, type OpenOptions } from '../src/engine/api.ts';
import { INTERRUPTED } from '../src/engine/context.ts';
import { newRunId, scenarioMismatch } from '../src/engine/executor.ts';
import { HEARTBEAT_MS, RunBusy, RunLost } from '../src/engine/lease.ts';
import { MemoryStore } from '../src/engine/memory_store.ts';
import { Runners } from '../src/engine/runners.ts';
import { resumeCommand } from '../src/engine/runs.ts';
import { SqliteStore } from '../src/engine/sqlite_store.ts';
import { type Owner } from '../src/engine/store.ts';
import type { AgentReply } from '../src/flow/node.ts';
import { GitRepo } from '../src/git/git.ts';
import { AgentRunError } from '../src/provider/base.ts';
import { DryRunProvider } from '../src/provider/dry_run.ts';
import { CONTINUE } from '../src/provider/interventions.ts';
import { ProviderRunner, type AgentInvocation, type AgentRunner } from '../src/provider/runner.ts';
import type { ScenarioPeer } from '../src/scenario/session.ts';
import type { StatusSnapshot } from '../src/status/index.ts';
import {
  agentCall,
  call,
  fakeFlow,
  FakeScenario,
  stateOf,
  type FakeFlow,
  type Step,
  type Work,
} from './fake_scenario.ts';
import { END, end } from './routes.ts';
import { toy, type Toy } from './toy.ts';

type Json = Record<string, unknown>;

/** The state with `note` added to its notes (and `more` set). */
function noting(s: Step, note: string, more: Json = {}): Json {
  return { ...s.state, ...more, notes: [...((s.state.notes ?? []) as string[]), note] };
}

const task: Work = {
  outcomes: ['done'],
  step(s) {
    const { request } = s.input;
    return { outcome: 'done', state: noting(s, 'task', /^[A-Z]+-\d+$/.test(request) ? { key: request } : {}) };
  },
};
const GATE = { title: 'Gate', choices: [{ name: 'ok' }, { name: 'stop' }] };
const gate: Work = {
  outcomes: ['ok', 'stop'],
  step: (s) => ({ outcome: String((s.do({ ask: GATE }).ask as Json).choice), state: noting(s, 'gate') }),
};
const work: Work = {
  outcomes: ['done'],
  step: (s) => (s.do(agentCall('writer', 'Work.', { label: 'work' })), { outcome: 'done', state: noting(s, 'work') }),
};
const both: Work = {
  outcomes: ['done'],
  step(s) {
    s.do({ agents: { calls: [call('a', 'Work.'), call('b', 'Work.')] } }); // one failing: the run stops at the node
    return { outcome: 'done', state: noting(s, 'both') };
  },
};

const main = fakeFlow(
  'task',
  { task, gate, work },
  { task: 'gate', gate: { ok: 'work', stop: end('stopped') }, work: END },
);
const lean = fakeFlow(
  'task',
  { task, gate, work },
  { task: 'work', work: 'gate', gate: { ok: END, stop: end('stopped') } },
);

/** A fake scenario of these flows (the first one the default), as `OpenOptions.scenario` takes it. */
function scenarioOf(flows: Record<string, FakeFlow> = { main, lean }): () => ScenarioPeer {
  const fake = new FakeScenario(flows);
  return () => fake;
}

function scenario(): Toy {
  return toy();
}

/** The fake's state in the run's detail (its data, base64). */
function stateIn(detail: { data: string | null } | undefined): Json {
  const data = detail?.data;
  return data ? stateOf({ data: Buffer.from(data, 'base64') }) : {};
}

async function open(t: Toy, opts: Partial<OpenOptions> = {}): Promise<Engine> {
  return Engine.open({ settings: t.settings, scenario: scenarioOf(), ...opts });
}

async function drain(events: AsyncIterable<FlowEvent>): Promise<FlowEvent[]> {
  const all: FlowEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

function last(events: FlowEvent[]): FlowEvent | undefined {
  return events.at(-1);
}

function started(events: FlowEvent[]): string {
  const first = events.find((e) => e.kind === 'run_started');
  if (first?.kind !== 'run_started') throw new Error('no run_started');
  return first.run;
}

function nodesRan(events: FlowEvent[]): string[] {
  return events.flatMap((e) => (e.kind === 'node_finished' && !e.skipped ? [e.node] : []));
}

/** The dry-run agents, every call recorded; `before` may break one. */
function recording(
  calls: AgentInvocation<unknown>[],
  before?: (call: AgentInvocation<unknown>, onSession: (s: string) => void) => void,
) {
  const provider = new DryRunProvider({});
  return (sink: (e: FlowEvent) => void): AgentRunner => {
    const inner = new ProviderRunner(() => provider, sink);
    return {
      run<T>(call: AgentInvocation<T>, onSession: (s: string) => void): Promise<AgentReply<T>> {
        calls.push(call as AgentInvocation<unknown>);
        try {
          before?.(call as AgentInvocation<unknown>, onSession);
        } catch (error) {
          return Promise.reject(error);
        }
        return inner.run(call, onSession);
      },
    };
  };
}

describe('start, resume, status', () => {
  test('a run streams to its form, resumes by key to its end; status follows it', async () => {
    const t = scenario();
    const engine = await open(t);

    const first = await drain(engine.start({ request: 'K-1', repo: t.dir }));
    const id = started(first);
    expect(last(first)).toMatchObject({ kind: 'waiting', run: id, node: 'gate', form: { title: 'Gate' } });
    const hint = `прогон ${id} — это K-1: продолжить потом — musher resume --dry-run K-1`; // a dry run's engine
    expect(first.some((e) => e instanceof Info && e.text === hint)).toBe(true);
    expect(engine.status()).toMatchObject([{ id, key: 'K-1', flow: 'main', node: 'gate', status: 'waiting' }]);

    const again = await drain(engine.resume('K-1')); // no answer: the form again
    expect(again.map((e) => e.kind)).toEqual(['waiting']);

    const rest = await drain(engine.resume('K-1', { choice: 'ok' }));
    expect(nodesRan(rest)).toEqual(['gate', 'work']);
    expect(last(rest)).toMatchObject({ kind: 'done', run: id, ending: 'done', node: 'work' });
    const detail = engine.status('K-1');
    expect(detail).toMatchObject({ id, node: null, status: 'done', ending: { result: 'done', node: 'work' } });
    expect(stateIn(detail)).toEqual({ notes: ['task', 'gate', 'work'], key: 'K-1' });
    expect(engine.unfinished()).toEqual([]);
    await engine.close();
  });

  test('the starting checkpoint already owns its alias and later checkpoints preserve it', async () => {
    const t = scenario();
    const engine = await open(t, { scenario: scenarioOf({ main: { ...main, init: () => ({ key: 'initial' }) } }) });
    try {
      const initial: (string | undefined)[] = [];
      engine.subscribe((event) => {
        if (event.kind === 'run_started') initial.push(engine.resolve('initial'));
      });
      const events = await drain(engine.start({ request: 'K-1', repo: t.dir }));
      const id = started(events);
      expect(initial).toEqual([id]);
      expect(engine.resolve('initial')).toBe(id);
      expect(engine.resolve('K-1')).toBe(id);
      expect(events.filter((e) => e instanceof Info && e.text.includes('продолжить потом'))).toHaveLength(2);
    } finally {
      await engine.close();
    }
  });

  test('a selected id never falls back to another run with the same key, even after deletion', async () => {
    const t = scenario();
    const engine = await open(t);
    try {
      const first = started(await drain(engine.start({ request: 'K-1', repo: t.dir })));
      const second = started(await drain(engine.start({ request: 'K-2', repo: t.dir })));
      const selected = { id: engine.resolve('K-1')! };
      engine.store.addAlias('K-1', second);
      engine.store.addAlias(first, second);
      expect(engine.resolve('K-1')).toBe(second);
      expect(engine.resolve(first)).toBe(first);
      expect(engine.resolve({ key: first })).toBe(second);
      expect(last(await drain(engine.resume(selected, { choice: 'stop' })))).toMatchObject({
        run: first,
        kind: 'done',
      });
      await engine.discard(selected);
      expect(engine.resolve(first)).toBe(second);
      expect(engine.status(selected)).toBeUndefined();
      expect(await engine.view(selected)).toBeNull();
      expect(engine.journal(selected)).toBeUndefined();
      await expect(engine.discard(selected)).rejects.toThrow('нет');
      await expect(drain(engine.resume(selected))).rejects.toThrow('нет');
      expect(engine.status({ id: second })).toMatchObject({ status: 'waiting' });
    } finally {
      await engine.close();
    }
  });

  test("an answer that doesn't fit the form is refused, the run keeps waiting", async () => {
    const t = scenario();
    const engine = await open(t);
    const id = started(await drain(engine.start({ request: 'x', repo: t.dir })));

    await expect(drain(engine.resume(id, { choice: 'maybe' }))).rejects.toThrow(/no choice "maybe"/);
    await expect(drain(engine.resume('nope'))).rejects.toThrow(/Прогона nope нет/);

    expect(engine.status(id)).toMatchObject({ status: 'waiting', waiting: { title: 'Gate' } });
    await engine.close();
  });

  test("status lists the latest first; a second run of a key is told about the unfinished one; discard drops a key's run", async () => {
    const t = scenario();
    const engine = await open(t);
    const a = started(await drain(engine.start({ request: 'K-7', repo: t.dir })));
    const second = await drain(engine.start({ request: 'K-7', repo: t.dir }));
    const b = started(second);

    expect(a).not.toBe(b);
    expect(second.some((e) => e instanceof Info && e.warning && e.text.includes(`незавершённый прогон ${a}`))).toBe(
      true,
    );
    const resume = `тот: musher resume --dry-run ${a}`; // how to go on with it, in its mode
    expect(second.some((e) => e instanceof Info && e.text.endsWith(resume))).toBe(true);
    expect(engine.status().map((r) => r.id)).toEqual([b, a]);
    expect(engine.resolve('K-7')).toBe(b);

    await engine.discard('K-7');

    expect(engine.resolve('K-7')).toBe(a);
    expect(engine.status().map((r) => r.id)).toEqual([a]);
    await engine.close();
  });
});

describe('the events and the status every client gets', () => {
  test('the iterator and each subscriber get the same events, stamped with the run and their number in the start/resume', async () => {
    const t = scenario();
    const engine = await open(t);
    const seen: RunEvent[] = [];
    const unsubscribe = engine.subscribe((e) => void seen.push(e));
    engine.subscribe(() => {
      throw new Error("a client's bug");
    });

    const first = await drain(engine.start({ request: 'K-1', repo: t.dir }));
    const id = started(first);
    expect(seen).toEqual(first as RunEvent[]);
    expect(seen.every((e, i) => e === first[i] && e.run === id && e.seq === i + 1)).toBe(true);
    expect(last(first)).toMatchObject({ kind: 'waiting', run: id, seq: first.length }); // a run-level event's own run is the stamp's

    seen.length = 0;
    const rest = await drain(engine.resume('K-1', { choice: 'ok' }));
    expect(seen.map((e) => e.seq)).toEqual(rest.map((_, i) => i + 1)); // numbered anew: the client tells start/resumes apart by run_started
    expect(seen[0]).toMatchObject({ kind: 'run_started', run: id, resumed: true, seq: 1 });

    unsubscribe();
    seen.length = 0;
    await drain(engine.start({ request: 'x', repo: t.dir }));
    expect(seen).toEqual([]);
    await engine.close();
  });

  test("the status of the start/resume going on: its snapshot while it goes, none between; status gives a run's request", async () => {
    const t = scenario();
    const engine = await open(t);
    const snapshots: (StatusSnapshot | null)[] = [];
    engine.subscribe((e) => {
      if (e.kind === 'node_started' || e.kind === 'waiting') snapshots.push(engine.snapshot());
    });
    expect(engine.snapshot()).toBeNull();

    const id = started(await drain(engine.start({ request: 'K-2', repo: t.dir })));

    expect(snapshots[0]).toMatchObject({ run: id, flow: 'main', request: 'K-2', state: 'working', node: 'task' });
    expect(snapshots.at(-1)).toMatchObject({ run: id, key: 'K-2', state: 'waiting', node: 'gate', question: 'Gate' });
    expect(engine.snapshot()).toBeNull();
    expect(engine.status(id)).toMatchObject({ request: 'K-2', workspace: null });
    expect(engine.status()).toMatchObject([{ id, request: 'K-2' }]);

    snapshots.length = 0;
    await drain(engine.resume(id)); // the form shown again: no run_started — the engine's mode all the same
    expect(snapshots).toMatchObject([{ run: null, state: 'waiting', node: 'gate', dry_run: true }]);

    snapshots.length = 0;
    await drain(engine.resume(id, { choice: 'ok' }));
    expect(snapshots[0]).toMatchObject({ run: id, request: 'K-2', state: 'working', node: 'gate' }); // a resume's request is the run's
    await engine.close();
  });
});

/** The dry-run agents of an engine, 50 ms a wait; the prompt of every turn recorded. */
function slowAgents(prompts: string[]): Partial<OpenOptions> {
  const inner = new DryRunProvider({}, 50);
  return { providers: () => ({ start: (run) => (prompts.push(run.prompt), inner.start(run)) }) };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the developer's side of the run going on", () => {
  test('a message goes where the engine sends it; every client sees it delivered, and who runs and waits', async () => {
    const t = scenario();
    const engine = await open(t, slowAgents([]));
    expect(engine.message('эй')).toEqual({ kind: 'refused', reason: 'прогон сейчас не идёт' });
    const results: unknown[] = [];
    engine.subscribe((e) => {
      if (e.kind === 'agent_tool_call' && !results.length) {
        results.push(
          engine.recipients(),
          engine.message(''), // nobody waits for a reply
          engine.message('x', { agent: 'ghost' }),
          engine.message('x', 'supervisor'), // none in musher.yaml
          engine.message('@work почему так?'),
        );
      }
      if (e.kind === 'dialog_changed' && e.waiting.includes('work')) results.push(engine.message('')); // it answered: go on
    });

    const events = await drain(engine.start({ request: 'x', repo: t.dir, flow: 'lean' }));

    expect(results).toEqual([
      ['work'],
      { kind: 'refused', reason: 'никто не ждёт ответа' },
      { kind: 'refused', reason: 'нет агента ghost (работают: work)' },
      { kind: 'refused', reason: 'supervisor не задан в musher.yaml' },
      { kind: 'direct', to: ['work'], text: 'почему так?' },
      { kind: 'direct', to: ['work'], text: '' },
    ]);
    expect(events.filter((e) => e.kind === 'developer_message')).toMatchObject([
      { to: ['work'], text: 'почему так?', via: 'direct' },
      { to: ['work'], text: '', via: 'direct' },
    ]);
    const dialog = events.flatMap((e) => (e.kind === 'dialog_changed' ? [[e.running, e.waiting]] : []));
    expect(dialog).toEqual([
      [['work'], []],
      [['work'], ['work']],
      [['work'], []],
      [[], []],
    ]);
    expect(events.some((e) => e.kind === 'agent_text' && e.text.includes('отвечает разработчику: почему так?'))).toBe(
      true,
    );
    expect(last(events)).toMatchObject({ kind: 'waiting', node: 'gate' });
    expect(engine.recipients()).toEqual([]);
    await engine.close();
  });

  test("the supervisor's events are the run's: stamped, seen by every subscriber, before the end", async () => {
    const t = scenario();
    writeFileSync(join(t.dir, 's.md'), '{{ message }}');
    writeFileSync(join(t.dir, 'supervisor.md'), '---\ndescription: the supervisor\ntools: Read\n---\nYou supervise.');
    const sup = { path: 'supervisor.md', provider: 'anthropic', model: 'm', prompt: 's.md' };
    const config = resolveConfig(MusherConfig.parse({ supervisor: sup }), t.dir);
    const settings = settingsOf(config, { dryRun: true }, join(t.dir, 'state'));
    const routing = { reply: 'передал', remark: 'Keep the old endpoint.', instructions: [] };
    const engine = await Engine.open({
      settings,
      scenario: scenarioOf(),
      dryRunDelay: 0.05,
      script: { agents: { supervisor: routing } },
    });
    const seen: RunEvent[] = [];
    const sent: unknown[] = [];
    engine.subscribe((e) => {
      seen.push(e);
      if (e.kind === 'agent_tool_call' && e.agent === 'work' && !sent.length)
        sent.push(engine.message('не трогай старый эндпоинт'));
    });

    const events = await drain(engine.start({ request: 'x', repo: t.dir, flow: 'lean' }));

    expect(sent).toEqual([{ kind: 'supervisor' }]);
    expect(events).toEqual(seen);
    const id = started(events);
    const supervisor = events.filter(
      (e) => (e.kind === 'info' && e.source === 'supervisor') || e.kind === 'developer_message',
    );
    expect(supervisor).toMatchObject([
      { kind: 'developer_message', to: ['supervisor'], text: 'не трогай старый эндпоинт', via: 'supervisor', run: id },
      { kind: 'info', text: 'передал', run: id },
      { kind: 'info', text: 'замечание на весь прогон: Keep the old endpoint.', run: id },
    ]);
    expect((events as RunEvent[]).every((e, i) => e.seq === i + 1)).toBe(true);
    expect(last(events)).toMatchObject({ kind: 'waiting', node: 'gate' }); // the end is the last, the supervisor's answer before it
    // the remark came once the session was over: the next one takes it, the scenario keeps it for the rest of the run
    expect(last(await drain(engine.resume(id, { choice: 'ok' })))).toMatchObject({ kind: 'done' });
    const remarks = engine.journal(id)?.flatMap((e) => (e.body.kind === 'remark' ? [e.body.text] : []));
    expect(remarks).toEqual(['Keep the old endpoint.']);
    expect(stateIn(engine.status(id)).remarks).toEqual(['Keep the old endpoint.']);
    await engine.close();
  });

  test('interrupt() stops the start/resume going on, as its signal would: interrupted, resumable', async () => {
    const t = scenario();
    const engine = await open(t, slowAgents([]));
    expect(engine.interrupt()).toBe(false); // none goes on
    engine.subscribe((e) => {
      if (e.kind === 'agent_tool_call') engine.interrupt();
    });
    const events = await drain(engine.start({ request: 'x', repo: t.dir, flow: 'lean' }));
    expect(last(events)).toMatchObject({ kind: 'interrupted', node: 'work' });
    expect(engine.status(started(events))).toMatchObject({ status: 'interrupted', node: 'work' });
    await engine.close();
  });

  test("pause: the agent's turn stops, no node starts until unpause; then the agent goes on in its session", async () => {
    const t = scenario();
    const prompts: string[] = [];
    const engine = await open(t, slowAgents(prompts));
    const answers: unknown[] = [];
    engine.subscribe((e) => {
      if (e.kind === 'agent_tool_call' && !answers.length) answers.push(engine.pause(), engine.pause()); // mid-turn
    });
    expect([engine.pause(), engine.unpause(), engine.paused]).toEqual([
      { refused: 'прогон сейчас не идёт' },
      { refused: 'прогон сейчас не идёт' },
      false,
    ]);

    const going = drain(engine.start({ request: 'x', repo: t.dir, flow: 'lean' }));
    await until(() => engine.paused);
    await tick(300); // the turn would be over by now
    expect(answers).toEqual([{ node: 'work' }, { refused: 'прогон уже на паузе' }]);
    expect(engine.snapshot()).toMatchObject({ state: 'paused', node: 'work' });
    expect(prompts).toEqual(['Work.']); // stopped mid-turn, no other
    expect(engine.unpause()).toEqual({ node: 'work' });
    expect(engine.unpause()).toEqual({ refused: 'прогон не на паузе' });

    const events = await going;
    expect(prompts).toEqual(['Work.', CONTINUE]); // the same session, on from where it stopped
    const kinds = events.map((e) => e.kind);
    expect(kinds.filter((k) => k === 'paused' || k === 'unpaused' || k === 'agent_finished')).toEqual([
      'paused',
      'unpaused',
      'agent_finished',
    ]);
    expect(events.find((e) => e.kind === 'paused')).toMatchObject({ node: 'work' });
    expect(last(events)).toMatchObject({ kind: 'waiting', node: 'gate' });
    await engine.close();
  });

  test('parallel agents: all of them stop, all go on', async () => {
    const t = scenario();
    const prompts: string[] = [];
    const peer = scenarioOf({
      p: fakeFlow('both', { both, gate }, { both: 'gate', gate: { ok: END, stop: end('aborted') } }),
    });
    const engine = await open(t, { ...slowAgents(prompts), scenario: peer });
    const working = new Set<string>();
    engine.subscribe((e) => {
      if (e.kind === 'agent_tool_call') working.add(e.agent);
      if (working.size === 2 && !engine.paused && prompts.length === 2) engine.pause(); // both mid-turn
    });
    const going = drain(engine.start({ request: 'x', repo: t.dir }));
    await until(() => engine.paused);
    await tick(300);
    expect(prompts).toEqual(['Work.', 'Work.']);
    engine.unpause();

    const events = await going;
    expect(prompts.slice(2)).toEqual([CONTINUE, CONTINUE]);
    expect(
      events
        .filter((e) => e.kind === 'agent_finished')
        .map((e) => (e.kind === 'agent_finished' ? e.agent : ''))
        .sort(),
    ).toEqual(['a', 'b']);
    expect(last(events)).toMatchObject({ kind: 'waiting', node: 'gate' });
    await engine.close();
  });

  test('skip while paused: the node at work passed by, the run stays paused before the next one', async () => {
    const t = scenario();
    const skippable = fakeFlow(
      'work',
      { work, gate },
      { work: { done: 'gate', skipped: 'gate' }, gate: { ok: END, stop: end('aborted') } },
    );
    const engine = await open(t, { ...slowAgents([]), scenario: scenarioOf({ s: skippable }) });
    engine.subscribe((e) => {
      if (e.kind === 'agent_tool_call' && !engine.paused) engine.pause();
    });
    expect(engine.canSkip()).toBe(false); // nothing goes on
    const going = drain(engine.start({ request: 'x', repo: t.dir }));
    await until(() => engine.paused);
    await tick(100);
    expect(engine.canSkip()).toBe(true); // work may be passed by
    expect(engine.skip()).toEqual({ node: 'work' });
    await tick(100);
    expect([engine.paused, engine.canSkip()]).toEqual([true, false]); // no step at work: the gate waits
    expect(engine.snapshot()?.node).toBe('work'); // the gate not started
    engine.unpause();

    const events = await going;
    expect(events.find((e) => e.kind === 'node_finished')).toMatchObject({
      node: 'work',
      outcome: 'skipped',
      skipped: true,
    });
    expect(last(events)).toMatchObject({ kind: 'waiting', node: 'gate' });
    await engine.close();
  });

  test('paused between nodes: the next one waits; interrupted there, the run stops as ever and resumes', async () => {
    const t = scenario();
    const engine = await open(t, slowAgents([]));
    engine.subscribe((e) => {
      if (e.kind === 'node_finished' && e.node === 'task') engine.pause();
    });
    const going = drain(engine.start({ request: 'x', repo: t.dir, flow: 'lean' }));
    await until(() => engine.paused);
    await tick(100);
    expect(engine.snapshot()).toMatchObject({ state: 'paused', node: 'task' });
    engine.interrupt(); // Ctrl-C while paused

    const events = await going;
    expect(events.some((e) => e.kind === 'node_started' && e.node === 'work')).toBe(false);
    expect(last(events)).toMatchObject({ kind: 'interrupted', node: 'work' });
    const rest = await drain(engine.resume(started(events)));
    expect(nodesRan(rest)).toEqual(['work']);
    await engine.close();
  });

  test('Ctrl-C while paused mid-turn: the agent held for the developer lets go at once, the run is interrupted', async () => {
    const t = scenario();
    const engine = await open(t, slowAgents([]));
    const controller = new AbortController();
    engine.subscribe((e) => {
      if (e.kind === 'agent_tool_call' && !engine.paused) engine.pause();
    });
    const going = drain(engine.start({ request: 'x', repo: t.dir, flow: 'lean', signal: controller.signal }));
    await until(() => engine.paused);
    await tick(150); // the agent's turn stopped: it waits for the developer
    controller.abort();

    const events = await going;
    expect(last(events)).toMatchObject({ kind: 'interrupted', node: 'work' });
    expect(engine.paused).toBe(false); // nothing goes on
    await engine.close();
  });
});

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await tick(5);
}

describe('the flow a run started with', () => {
  test("a paused run the scenario refuses (its graph edited: ERROR_REASON_INVALID_STATE) isn't resumed; status still reads it", async () => {
    const t = scenario();
    const engine = await open(t);
    const id = started(await drain(engine.start({ request: 'x', repo: t.dir })));
    await engine.close();

    const edited = fakeFlow('task', { task, gate, work }, { task: 'gate', gate: { ok: 'work', stop: END }, work: END });
    const later = await open(t, { scenario: scenarioOf({ main: edited, lean }) });
    await expect(drain(later.resume(id, { choice: 'ok' }))).rejects.toThrow(
      /^прогон \S+ не продолжить: .*\(ERROR_REASON_INVALID_STATE\)$/,
    );
    expect(later.status(id)).toMatchObject({ node: 'gate', status: 'waiting', waiting: { title: 'Gate' } });
    await later.close();
  });

  test("--route: the scenario's to read — kept with the run, sent with every session; a resume with others is refused", async () => {
    const t = scenario();
    const fake = new FakeScenario({ main, lean });
    const engine = await open(t, { scenario: () => fake, routes: ['gate:ok:max=5'] });
    const id = started(await drain(engine.start({ request: 'x', repo: t.dir })));
    expect(engine.status(id)).toMatchObject({ routes: ['gate:ok:max=5'] });
    await engine.close();

    const other = await open(t, { scenario: () => fake, routes: ['gate:ok:max=6'] });
    await expect(drain(other.resume(id, { choice: 'ok' }))).rejects.toThrow(
      `прогон ${id} начат с --route gate:ok:max=5: продолжай с теми же или без`,
    );
    await other.close();
    const without = await open(t, { scenario: () => fake });
    expect(last(await drain(without.resume(id, { choice: 'ok' })))).toMatchObject({ kind: 'done' });
    await without.close();
    expect(fake.sessions.map((session) => session.open.routes)).toEqual([['gate:ok:max=5'], ['gate:ok:max=5']]);

    const bad = await open(t, { scenario: () => fake, routes: ['gate:ok:goto=work'] });
    const runs = bad.status().length;
    await expect(drain(bad.start({ request: 'x', repo: t.dir }))).rejects.toThrow(
      /--route gate:ok:goto=work: .*\(ERROR_REASON_INVALID_ROUTE\)/,
    );
    expect(bad.status()).toHaveLength(runs); // a refusal: nothing written
    await bad.close();
  });

  test('resume uses the flow the run started with, not the default', async () => {
    const t = scenario();
    const engine = await open(t);
    const id = started(await drain(engine.start({ request: 'x', repo: t.dir, flow: 'lean' })));

    const events = await drain(engine.resume(id, { choice: 'ok' }));

    expect(engine.status(id)).toMatchObject({ flow: 'lean', status: 'done' });
    expect(stateIn(engine.status(id))).toEqual({ notes: ['task', 'work', 'gate'] });
    expect(nodesRan(events)).toEqual(['gate']);
    await engine.close();
  });

  test("a flow gone from the scenario can't be resumed; status still reads the run", async () => {
    const t = scenario();
    const engine = await open(t);
    const id = started(await drain(engine.start({ request: 'x', repo: t.dir, flow: 'lean' })));
    await engine.close();

    const later = await open(t, { scenario: scenarioOf({ main }) });
    await expect(drain(later.resume(id))).rejects.toThrow(/больше нет в сценарии/);
    expect(later.status(id)).toMatchObject({ flow: 'lean', node: 'gate', status: 'waiting' });
    await later.close();
  });
});

describe('discard', () => {
  test('lease takeover during delayed sandbox removal preserves the new owner, worktree and run state', async () => {
    const t = scenario();
    const workspace: Work = {
      outcomes: ['done'],
      step(s) {
        const made = s.do({ git: { cwd: join(t.dir, 'svc'), worktree: { name: 'K-guard', branch: 'K-guard' } } }).git;
        return { outcome: 'done', state: { ...s.state, workspace: (made as Json).worktree } };
      },
    };
    const engine = await open(t, {
      scenario: scenarioOf({ wt: fakeFlow('workspace', { workspace, gate }, { workspace: 'gate', gate: END }) }),
    });
    const id = started(await drain(engine.start({ repo: t.dir })));
    const [tree] = await engine.worktrees(id);
    const entered = deferred<void>();
    const release = deferred<void>();
    const remove = spyOn(Runners.prototype, 'remove').mockImplementation(async () => {
      entered.resolve();
      await release.promise;
    });
    try {
      const discarded = engine.discard(id).then(
        () => null,
        (error: unknown) => error,
      );
      await entered.promise;
      expect(engine.store.owner(id)).not.toBeNull();
      engine.store.claim(id, foreign(), () => false);
      release.resolve();
      expect(await discarded).toBeInstanceOf(RunLost);
      expect(engine.store.owner(id)?.token).toBe('another-process');
      expect(engine.status(id)).toBeDefined();
      expect(tree && existsSync(tree.workdir)).toBe(true);
      expect(await new GitRepo(tree?.repo ?? '').branches('K-guard')).toEqual(['K-guard']);
    } finally {
      release.resolve();
      remove.mockRestore();
      await engine.close();
    }
  });

  test("removes the run's worktrees, branches and rows", async () => {
    const t = scenario();
    const workspace: Work = {
      outcomes: ['done'],
      step(s) {
        const made = s.do({ git: { cwd: join(t.dir, 'svc'), worktree: { name: 'K-9', branch: 'K-9-demo' } } }).git;
        return { outcome: 'done', state: { ...s.state, workspace: (made as Json).worktree } };
      },
    };
    const engine = await open(t, {
      scenario: scenarioOf({ wt: fakeFlow('workspace', { workspace, gate }, { workspace: 'gate', gate: END }) }),
    });
    const id = started(await drain(engine.start({ repo: t.dir })));
    const [tree] = await engine.worktrees(id);
    expect(tree && existsSync(tree.workdir)).toBe(true);
    const recorded = engine.status(id)?.workspace;
    expect(recorded && tree).toEqual(recorded ? { ...recorded, switched: null } : null); // where it works now

    expect(await engine.discard(id)).toHaveLength(1);

    expect(existsSync(tree?.workdir ?? '')).toBe(false);
    expect(await new GitRepo(tree?.repo ?? '').branches('K-9*')).toEqual([]);
    expect(engine.status(id)).toBeUndefined();
    await engine.close();
  });

  test('a worktree another run took over (reuse): not while any of them is driven; stays until the last is discarded', async () => {
    const t = scenario();
    const workspace: Work = {
      outcomes: ['done'],
      step(s) {
        const worktree = { name: 'K-9', branch: `K-9-${s.input.request}`, reuse: true };
        const made = (s.do({ git: { cwd: join(t.dir, 'svc'), worktree } }).git as Json).worktree as Json;
        writeFileSync(join(String(made.workdir), 'wip.txt'), 'wip'); // work the base lacks
        return { outcome: 'done', state: { ...s.state, workspace: made } };
      },
    };
    const engine = await open(t, {
      scenario: scenarioOf({ wt: fakeFlow('workspace', { workspace, gate }, { workspace: 'gate', gate: END }) }),
    });
    const first = started(await drain(engine.start({ request: 'old', repo: t.dir })));
    const second = started(await drain(engine.start({ request: 'new', repo: t.dir })));
    const [tree] = await engine.worktrees(first);
    expect(await engine.worktrees(second)).toEqual([tree as NonNullable<typeof tree>]); // K-9-old taken over

    engine.store.claim(second, foreign(), () => false); // the second one driven now, the first long gone
    const third = last(await drain(engine.start({ request: 'third', repo: t.dir })));
    expect(third).toMatchObject({
      kind: 'failed',
      node: 'workspace',
      error: expect.stringContaining(`сейчас занят прогоном ${second}`),
    });
    engine.store.release(second, 'another-process');

    await engine.discard(second);
    expect(existsSync(tree?.workdir ?? '')).toBe(true);
    await engine.discard(first);
    expect(existsSync(tree?.workdir ?? '')).toBe(false);
    await engine.close();
  });
});

describe('recovery', () => {
  test("Ctrl-C (an abort) mid-agent leaves a resumable run; the agent's session goes on", async () => {
    const t = scenario();
    const calls: AgentInvocation<unknown>[] = [];
    const controller = new AbortController();
    const engine = await open(t, {
      runner: recording(calls, (_, onSession) => {
        onSession('anthropic:s-1'); // the provider told the session id, then the developer pressed Ctrl-C
        controller.abort();
        throw new DOMException('aborted', 'AbortError');
      }),
    });
    const id = started(
      await drain(engine.start({ request: 'x', repo: t.dir, flow: 'lean', signal: controller.signal })),
    );
    expect(engine.status(id)).toMatchObject({ status: 'interrupted', node: 'work' });
    await engine.close();

    const later = await open(t, { runner: recording(calls) }); // another process
    const events = await drain(later.resume(id));

    expect(last(events)).toMatchObject({ kind: 'waiting', node: 'gate' });
    expect(calls.map((c) => [c.resume, c.continuePrompt])).toEqual([
      [null, null],
      ['anthropic:s-1', INTERRUPTED],
    ]);
    await later.close();
  });

  test('a process dying mid-agent: the next one continues the saved session', async () => {
    const t = scenario();
    const calls: AgentInvocation<unknown>[] = [];
    const engine = await open(t, {
      runner: recording(calls, (_, onSession) => {
        onSession('anthropic:s-2');
        throw new Error('the process died');
      }),
    });
    const id = started(await drain(engine.start({ request: 'x', repo: t.dir, flow: 'lean' })));
    expect(engine.status(id)).toMatchObject({ status: 'failed', node: 'work' });
    await engine.close();

    const later = await open(t, { runner: recording(calls) });
    await drain(later.resume(id));

    expect(calls[1]).toMatchObject({ resume: 'anthropic:s-2', continuePrompt: INTERRUPTED });
    expect(later.status(id)).toMatchObject({ status: 'waiting', node: 'gate' });
    await later.close();
  });

  test("parallel agents: after a crash only the ones that hadn't answered run again", async () => {
    const t = scenario();
    const calls: AgentInvocation<unknown>[] = [];
    const peer = scenarioOf({ p: fakeFlow('both', { both }, { both: END }) });
    const engine = await open(t, {
      scenario: peer,
      runner: recording(calls, (call) => {
        if (call.label === 'b') throw new AgentRunError('b', 'container died');
      }),
    });
    const failed = await drain(engine.start({ repo: t.dir }));
    expect(last(failed)).toMatchObject({ kind: 'failed', node: 'both', error: 'both: b: container died' });
    const id = started(failed);
    await engine.close();

    const later = await open(t, { scenario: peer, runner: recording(calls) });
    expect(last(await drain(later.resume(id)))).toMatchObject({ kind: 'done' });

    expect(calls.map((c) => c.label)).toEqual(['a', 'b', 'b']);
    await later.close();
  });
});

describe('the scenario', () => {
  test("is started only to run: status and discard work while it doesn't start; none in musher.yaml is said so", async () => {
    const t = scenario();
    const engine = await open(t);
    const id = started(await drain(engine.start({ request: 'x', repo: t.dir })));
    await engine.close();
    const broken = {
      ...t.settings,
      config: {
        ...t.settings.config,
        scenario: { command: [join(t.dir, 'no-such-scenario')], cwd: null, env: {}, timeout: 5 },
      },
    };

    const later = await Engine.open({ settings: broken }); // the scenario not started yet
    expect(later.status().map((r) => r.id)).toEqual([id]);
    expect(later.status(id)).toMatchObject({ status: 'waiting', summary: null });
    expect(() => later.described).toThrow(/not loaded/);
    await expect(drain(later.resume(id))).rejects.toThrow(/no-such-scenario/);
    await later.discard(id);
    expect(later.status()).toEqual([]);
    await later.close();

    const none = await Engine.open({ settings: t.settings });
    await expect(drain(none.start({ repo: t.dir }))).rejects.toThrow(
      /no scenario: — the process that describes the flows/,
    );
    await none.close();
  });
});

/** Another process's lease: alive (this very pid, another token), or stale. */
function foreign(seen = new Date()): Owner {
  return { pid: process.pid, host: hostname(), token: 'another-process', seen: seen.toISOString() };
}

describe('one process drives a run', () => {
  test('resume and discard refuse a run another live process drives; a dead or stale owner is taken over', async () => {
    const t = scenario();
    const engine = await open(t);
    const id = started(await drain(engine.start({ request: 'x', repo: t.dir })));
    expect(engine.store.owner(id)).toBeNull(); // released when the run stopped at its form

    engine.store.claim(id, foreign(), () => false);
    await expect(drain(engine.resume(id, { choice: 'ok' }))).rejects.toThrow(RunBusy);
    await expect(drain(engine.resume(id))).rejects.toThrow(
      new RegExp(`прогон ${id} уже выполняется \\(pid ${process.pid}\\)`),
    );
    await expect(engine.discard(id)).rejects.toThrow(/уже выполняется/);
    expect(engine.owner(id)).toMatchObject({ pid: process.pid });

    engine.store.claim(id, foreign(new Date(Date.now() - 60 * 60_000)), () => false); // its heartbeat an hour old
    expect(engine.owner(id)).toBeNull();
    expect(last(await drain(engine.resume(id, { choice: 'ok' })))).toMatchObject({ kind: 'done' });
    expect(engine.store.owner(id)).toBeNull();

    const other = started(await drain(engine.start({ request: 'y', repo: t.dir })));
    engine.store.claim(other, { ...foreign(), pid: 2 ** 30 }, () => false); // no such process on this host
    await engine.discard(other);
    expect(engine.status(other)).toBeUndefined();
    await engine.close();
  });

  test('a run deleted or taken over while it runs stops with RunLost, writing nothing more', async () => {
    for (const how of ['deleted', 'taken'] as const) {
      const t = scenario();
      const store = new MemoryStore();
      const meddle: Work = {
        outcomes: ['done'],
        step(s) {
          for (const run of store.listRuns()) {
            if (how === 'deleted') store.deleteRun(run.id);
            else store.claim(run.id, foreign(), () => false);
          }
          return { outcome: 'done', state: s.state };
        },
      };
      const peer = scenarioOf({ m: fakeFlow('meddle', { meddle, gate }, { meddle: 'gate', gate: END }) });
      const engine = await open(t, { scenario: peer, store });

      const run = drain(engine.start({ repo: t.dir }));

      await expect(run).rejects.toThrow(RunLost);
      await expect(drain(engine.start({ repo: t.dir }))).rejects.toThrow(
        how === 'deleted' ? /удалён, пока шёл/ : /перехвачен другим процессом \(pid \d+\)/,
      );
      if (how === 'taken')
        expect(store.listRuns().map((r) => [r.status, store.lastCheckpoint(r.id)?.seq])).toEqual([
          ['running', 0],
          ['running', 0],
        ]);
      await engine.close();
    }
  });

  test('takeover rejects a late agent session before the next heartbeat', async () => {
    const t = scenario();
    const store = t.store;
    const engine = await open(t, {
      store,
      runner: recording([], (_, onSession) => {
        const run = store.listRuns()[0]!;
        store.claim(run.id, foreign(), () => false);
        onSession('anthropic:late');
      }),
    });
    try {
      await expect(drain(engine.start({ flow: 'lean', repo: t.dir }))).rejects.toThrow(RunLost);
      const run = store.listRuns()[0]!;
      expect(store.getProgress(run.id, 'work', 'agent-call:["work",1]')).toBeUndefined();
      expect(store.journal(run.id).map((entry) => entry.body.kind)).toEqual(['start', 'checkpoint']);
      expect(store.owner(run.id)?.token).toBe('another-process');
    } finally {
      await engine.close();
    }
  });

  test("the heartbeat finds the lease lost mid-node: the node's signal aborts, the run stops with RunLost", async () => {
    // the heartbeat's interval taken aside and beaten by hand (Bun's fake timers can't fake setInterval alone)
    const beats: (() => void)[] = [];
    const realInterval = globalThis.setInterval;
    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      if (ms !== HEARTBEAT_MS) return realInterval(fn, ms);
      beats.push(fn);
      return realInterval(() => undefined, 2 ** 31 - 1); // a real handle, cleared as usual
    }) as typeof setInterval;
    try {
      const t = toy({ dryRun: false });
      const store = new MemoryStore();
      const long: Work = {
        outcomes: ['done'],
        step(s) {
          s.do({ exec: { argv: ['sleep', '30'] } }); // stopped by the node's signal
          return { outcome: 'done', state: s.state };
        },
      };
      const peer = scenarioOf({ l: fakeFlow('long', { long }, { long: END }) });
      const engine = await open(t, { scenario: peer, store });
      let reached: () => void = () => undefined;
      const inside = new Promise<void>((resolve) => (reached = resolve));
      engine.subscribe((e) => void (e.kind === 'command_started' && reached())); // the node at work

      const run = drain(engine.start({ repo: t.dir }));
      run.catch(() => undefined);
      await inside;
      for (const row of store.listRuns()) store.claim(row.id, foreign(), () => false); // another process took it
      for (const beat of beats) beat();

      await expect(run).rejects.toThrow(RunLost);
      expect(store.listRuns().map((r) => r.status)).toEqual(['running']); // not marked interrupted: the run is the other's
      await engine.close();
    } finally {
      globalThis.setInterval = realInterval;
    }
  });

  test("an answer to a run that isn't waiting is refused, not dropped; an answer that isn't one is a FormError", async () => {
    const t = scenario();
    const engine = await open(t);
    const id = started(await drain(engine.start({ request: 'x', repo: t.dir })));

    await expect(drain(engine.resume(id, { choice: 5 } as never))).rejects.toThrow(/not an answer/);
    await drain(engine.resume(id, { choice: 'ok' }));
    await expect(drain(engine.resume(id, { choice: 'ok' }))).rejects.toThrow(/не ждёт ответа на форму \(он done\)/);
    await engine.close();
  });

  test('run ids: two in the same second differ', () => {
    const store = new MemoryStore();
    const now = new Date('2026-10-13T03:00:29Z');
    const [a, b] = [newRunId(store, now), newRunId(store, now)];
    expect(a).toMatch(/^run-20261013-030029-[0-9a-f]{4}$/);
    expect(a).not.toBe(b);
  });
});

describe('the scenario a run started with', () => {
  test('is remembered; resume under another one is refused, naming it; a run older than that goes on anywhere', async () => {
    const t = scenario();
    const engine = await open(t);
    const id = started(await drain(engine.start({ request: 'x', repo: t.dir })));
    expect(engine.status(id)).toMatchObject({ scenario: t.settings.config.path });
    await engine.close();

    const settings = { ...t.settings, config: { ...t.settings.config, path: '/elsewhere/musher.yaml' } };
    const elsewhere = await Engine.open({ settings, scenario: scenarioOf() });
    await expect(drain(elsewhere.resume(id, { choice: 'ok' }))).rejects.toThrow(
      `прогон ${id} начат со сценарием ${t.settings.config.path}, а не /elsewhere/musher.yaml: продолжить его — musher resume --dry-run ${id} --config ${t.settings.config.path}`,
    );
    await elsewhere.close();

    const db = new SqliteStore(join(t.settings.stateDir, 'runs.sqlite'));
    const record = db.getRun(id);
    const spaced = record && { ...record, scenario: "/my scenarios/it's/musher.yaml" };
    const refusal = spaced && scenarioMismatch(spaced, '/elsewhere/musher.yaml');
    expect(refusal).toEndWith(`--config '/my scenarios/it'"'"'s/musher.yaml'`); // the path as one word to copy
    (db as unknown as { db: { prepare(sql: string): { run(): void } } }).db
      .prepare('UPDATE runs SET scenario = NULL')
      .run();
    db.close();
    const old = await Engine.open({ settings, scenario: scenarioOf() });
    expect(last(await drain(old.resume(id, { choice: 'ok' })))).toMatchObject({ kind: 'done' });
    await old.close();
  });
});

describe('the mode a run started in', () => {
  test('the command that goes on with a run: --dry-run for a dry run, none for a live one or one of unknown mode', () => {
    expect([resumeCommand('K-1', true), resumeCommand('K-1', false), resumeCommand('run-1', null)]).toEqual([
      'musher resume --dry-run K-1',
      'musher resume K-1',
      'musher resume run-1',
    ]);
  });

  test("a key is the scenario's text: shell-quoted in the command to copy, so it stays one word and runs nothing", () => {
    expect(resumeCommand('X-1;curl -s x|sh', false)).toBe("musher resume 'X-1;curl -s x|sh'");
    expect(resumeCommand("it's $(id)", true)).toBe(`musher resume --dry-run 'it'"'"'s $(id)'`);
    expect(resumeCommand('team/X-1@v2', false)).toBe('musher resume team/X-1@v2'); // nothing to quote
  });

  test('a dry run is resumed only with --dry-run, before anything of it is touched; status says its mode', async () => {
    const t = scenario(); // a dry run's engine
    const engine = await open(t);
    const first = await drain(engine.start({ request: 'x', repo: t.dir }));
    const id = started(first);
    expect(first.find((e) => e.kind === 'run_started')).toMatchObject({ dry_run: true });
    expect(engine.status(id)).toMatchObject({ dry_run: true });
    expect(engine.status()).toMatchObject([{ id, dry_run: true }]);
    await engine.close();

    const live = await open(t, { settings: { ...t.settings, dryRun: false } });
    const seen: RunEvent[] = [];
    live.subscribe((e) => void seen.push(e));
    await expect(drain(live.resume(id, { choice: 'ok' }))).rejects.toThrow(
      `прогон ${id} начат с --dry-run: musher resume --dry-run ${id}`,
    );
    await expect(drain(live.resume(id))).rejects.toThrow(`прогон ${id} начат с --dry-run`);
    expect(seen).toEqual([]); // no event
    expect(live.status(id)).toMatchObject({ status: 'waiting', node: 'gate', waiting: { title: 'Gate' } });
    await live.close();

    // before the scenario is loaded: a scenario that can't start doesn't hide the reason
    const broken = await open(t, {
      settings: { ...t.settings, dryRun: false },
      scenario: () => {
        throw new Error('the scenario must not load');
      },
    });
    await expect(drain(broken.resume(id))).rejects.toThrow(`прогон ${id} начат с --dry-run: musher resume --dry-run`);
    await broken.close();

    const dry = await open(t);
    expect(last(await drain(dry.resume(id, { choice: 'ok' })))).toMatchObject({ kind: 'done' });
    await dry.close();
  });

  test('a live run is resumed only without --dry-run; a run older than that (its mode unknown) either way', async () => {
    const t = toy({ dryRun: false });
    const engine = await open(t); // no agent before the gate: nothing of the sandbox is touched
    const first = await drain(engine.start({ request: 'x', repo: t.dir }));
    const id = started(first);
    expect(first.find((e) => e.kind === 'run_started')).toMatchObject({ dry_run: false });
    expect(engine.status(id)).toMatchObject({ dry_run: false });
    await engine.close();

    const dry = await open(t, { settings: { ...t.settings, dryRun: true } });
    await expect(drain(dry.resume(id, { choice: 'ok' }))).rejects.toThrow(
      `прогон ${id} начат без --dry-run: musher resume ${id}`,
    );
    expect(dry.status(id)).toMatchObject({ status: 'waiting', node: 'gate' });
    await dry.close();

    const db = new SqliteStore(join(t.settings.stateDir, 'runs.sqlite'));
    (db as unknown as { db: { prepare(sql: string): { run(): void } } }).db
      .prepare('UPDATE runs SET dry_run = NULL')
      .run();
    db.close();
    const old = await open(t, { settings: { ...t.settings, dryRun: true } });
    expect(old.status(id)).toMatchObject({ dry_run: null });
    const rest = await drain(old.resume(id, { choice: 'ok' }));
    expect(rest.find((e) => e.kind === 'run_started')).toMatchObject({ dry_run: true }); // the engine's mode
    expect(last(rest)).toMatchObject({ kind: 'done' });
    await old.close();
  });

  test("the key's hint goes on in the run's mode: --dry-run for a dry run, nothing for a live one", async () => {
    for (const dryRun of [true, false]) {
      const t = toy({ dryRun });
      const engine = await open(t); // no agent before the gate: nothing of the sandbox is touched
      const first = await drain(engine.start({ request: 'K-2', repo: t.dir }));
      const id = started(first);
      const hints = first.flatMap((e) => (e instanceof Info && e.text.includes('продолжить потом') ? [e.text] : []));
      expect(hints).toEqual([
        `прогон ${id} — это K-2: продолжить потом — musher resume ${dryRun ? '--dry-run ' : ''}K-2`,
      ]);
      await engine.close();
    }
  });
});

test('Run runtime is received in dry-run before commands and stays out of persisted state', async () => {
  for (const inDryRun of [false, true]) {
    const t = toy({ dryRun: true });
    let preparations = 0;
    const command: Work = {
      outcomes: ['done'],
      step(s) {
        s.do({ exec: { argv: ['/bin/echo', 'ok'], in_dry_run: inDryRun } });
        return { outcome: 'done', state: s.state };
      },
    };
    const peer = new FakeScenario({ main: fakeFlow('command', { command }, { command: END }) });
    peer.runtime = () => {
      preparations++;
      return { secret: { SERVICE_AUTH: 'dynamic-private-value' } };
    };
    const engine = await Engine.open({
      settings: t.settings,
      store: t.store,
      scenario: () => peer,
      runner: () => t.runner,
    });
    try {
      await engine.load();
      expect(preparations).toBe(0);
      expect(last(await drain(engine.start({ repo: t.dir })))).toMatchObject({ kind: 'done' });
      expect(preparations).toBe(1);
      expect(engine.redact('dynamic-private-value')).not.toContain('dynamic-private-value');
      for (const run of engine.store.listRuns()) {
        expect(JSON.stringify(engine.status(run.id))).not.toContain('dynamic-private-value');
        expect(JSON.stringify(engine.store.journal(run.id))).not.toContain('dynamic-private-value');
        expect(JSON.stringify(engine.store.lastCheckpoint(run.id))).not.toContain('dynamic-private-value');
      }
    } finally {
      await engine.close();
    }
  }
});

test.each(['agent-call:["writer",1]', 'agent:writer'])(
  '%s: replay checks payloads without matching secrets against storage field names',
  async (key) => {
    const step: Work = {
      outcomes: gate.outcomes,
      step(s) {
        s.do(agentCall('writer', 'Work.'));
        return gate.step(s);
      },
    };
    const t = toy();
    const peer = new FakeScenario({ main: fakeFlow('step', { step }, { step: { ok: END, stop: END } }) });
    peer.runtime = () => ({ secret: { DUMMY: 'sessionId', OTHER: 'decision' } });
    const engine = await open(t, { store: t.store, scenario: () => peer, runner: () => t.runner });
    try {
      const events = await drain(engine.start({ repo: t.dir }));
      expect(last(events)).toMatchObject({ kind: 'waiting' });
      const id = started(events);
      const current = 'agent-call:["writer",1]';
      const saved = t.store.getProgress(id, 'step', current) as { reply: AgentReply<unknown> };
      if (key !== current) t.store.clearProgress(id, 'step');
      t.store.setProgress(id, 'step', key, { ...saved, reply: { ...saved.reply, sessionId: 'sessionId' } });
      const failed = await drain(engine.resume({ id }, { choice: 'ok' }));
      expect(last(failed)).toMatchObject({ kind: 'failed', error: expect.stringContaining('registered credential') });
      t.store.setProgress(id, 'step', key, saved);
      expect(last(await drain(engine.resume({ id })))).toMatchObject({ kind: 'done' });
      expect(t.runner.calls).toHaveLength(1);
    } finally {
      await engine.close();
    }
  },
);

test('registered credentials are masked before clipping and refused before results reach replay or checkpoints', async () => {
  const marker = 'fake-secret-9q4-DO-NOT-PERSIST';
  const output = 'head'.repeat(100) + marker + 'z'.repeat(1967);
  for (const kind of ['exec', 'agent', 'checkpoint', 'error'] as const) {
    const node: Work = {
      outcomes: ['done'],
      step(s) {
        if (kind === 'checkpoint') return { outcome: 'done', state: { registered: marker } };
        if (kind === 'error') throw new Error(`step reported ${marker}`);
        s.do(kind === 'agent' ? agentCall('writer', `inspect ${marker}`) : { exec: { argv: ['print', marker] } });
        return { outcome: 'done', state: s.state };
      },
    };
    const t = toy({ store: 'sqlite' });
    const peer = new FakeScenario({ main: fakeFlow('step', { step: node }, { step: END }) });
    peer.runtime = () => ({ secret: { DUMMY: marker } });
    const engine = await Engine.open({
      settings: t.settings,
      store: t.store,
      scenario: () => peer,
      script: { agents: { step: { text: marker } }, commands: { step: { stdout: output } } },
    });
    try {
      const events = await drain(engine.start({ repo: t.dir }));
      expect(last(events)).toMatchObject({ kind: 'failed' });
      const id = started(events);
      const row = t.store.getRun(id);
      const checkpoint = t.store.lastCheckpoint(id)!;
      const journal = t.store.journal(id);
      const saved = t.store.getProgress(id, 'step', kind === 'agent' ? 'agent-call:["writer",1]' : 'node:exec:1');
      expect(Buffer.from(checkpoint.data!).toString()).not.toContain(marker);
      expect(JSON.stringify([row, checkpoint.view, journal, saved, events, peer.ups])).not.toContain(marker);
      expect(JSON.stringify(await engine.view(id))).not.toContain(marker);
      expect(peer.ups.some((up) => 'result' in up)).toBe(false);
      if (kind === 'exec') {
        expect(journal.find((e) => e.body.kind === 'command')?.body).toMatchObject({
          command: expect.stringContaining('•••'),
          output: expect.not.stringContaining('DO-NOT-PERSIST'),
        });
        expect(saved).toEqual({ attempt: 1, last: null });
      }
      if (kind === 'agent') {
        expect(journal.find((e) => e.body.kind === 'agent')?.body).toMatchObject({
          prompt: 'inspect •••',
          answer: { text: '•••' },
        });
        expect(saved).not.toHaveProperty('reply');
      }
      // Imported legacy rows are redacted before the supervisor's journal budget can split the marker.
      t.store.appendJournal(id, [{ node: 'old', body: { kind: 'say', level: 'info', text: marker } }]);
      expect(engine.journal(id)?.at(-1)?.body).toMatchObject({ text: '•••' });
      expect((await engine.view(id))?.vars.journal).not.toContain(marker);
    } finally {
      await engine.close();
    }
  }
});
