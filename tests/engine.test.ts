/**
 * The executor on a fake scenario that routes its flows itself, through a session per start/resume: a run's steps and
 * checkpoints, what is stored with them (the data, the view) and told (stages, limits), skips (`--skip`, the node's
 * own, Ctrl+S), the session's turns (the timer, remarks, a form ending it, a resume from the data), refusals against
 * failures, recovery, musher's journal of the run.
 */

import { describe, expect, test } from 'bun:test';
import { Info } from '../src/core/events.ts';
import { INTERRUPTED, RunContext } from '../src/engine/context.ts';
import { FlowError } from '../src/engine/errors.ts';
import { RunLease, RunLost } from '../src/engine/lease.ts';
import { Redactor } from '../src/engine/redact.ts';
import { FormError } from '../src/flow/form.ts';
import type { AgentReply } from '../src/flow/node.ts';
import { AgentRunError } from '../src/provider/base.ts';
import type { AgentInvocation, AgentRunner } from '../src/provider/runner.ts';
import {
  agentCall,
  answerOf,
  fakeFlow,
  fakeToy,
  stateOf,
  type FakeFlow,
  type FakeNode,
  type Step,
  type Work,
} from './fake_scenario.ts';
import { END, end, nodeRouting, retry } from './routes.ts';
import { drive, STORES, type ToyOptions } from './toy.ts';

type Json = Record<string, unknown>;

const VERDICT = {
  type: 'object',
  properties: { verdict: { type: 'string', enum: ['ok', 'bad'] }, note: { type: 'string' } },
  required: ['verdict', 'note'],
  additionalProperties: false,
};
const PASSED = {
  type: 'object',
  properties: { passed: { type: 'boolean' } },
  required: ['passed'],
  additionalProperties: false,
};

/** The node's state with `fields` set. */
function put(s: Step, fields: Json): Json {
  return { ...s.state, ...fields };
}

const check: Work = {
  outcomes: ['ok', 'bad'],
  step(s) {
    const a = answerOf(s.do(agentCall('checker', 'Check.', { output_schema: VERDICT }))).answer;
    return { outcome: String(a.verdict), state: put(s, { check: a, why: a.note }) };
  },
};
const fix: Work = {
  outcomes: ['done'],
  step(s) {
    const reply = answerOf(s.do(agentCall('writer', `Fix: ${(s.state.why as string | undefined) ?? ''}`)));
    return { outcome: 'done', state: put(s, { fix: reply.answer.text }) };
  },
};
const tests: Work = {
  outcomes: ['passed', 'failing'],
  step(s) {
    const a = answerOf(s.do(agentCall('checker', 'Test.', { output_schema: PASSED }))).answer;
    return { outcome: a.passed ? 'passed' : 'failing', state: s.state };
  },
};
const GATE = {
  title: 'Gate',
  default: 'ok',
  choices: [{ name: 'ok' }, { name: 'fix', comment: 'COMMENT_OPTIONAL' }, { name: 'stop' }],
};
const gate: Work = {
  outcomes: ['ok', 'fix', 'stop'],
  step: (s) => ({ outcome: String((s.do({ ask: GATE }).ask as Json).choice), state: s.state }),
};
/** A step that counts its visits in the state. */
const count: Work = {
  outcomes: ['done'],
  step: (s) => ({ outcome: 'done', state: put(s, { count: Number(s.state.count ?? 0) + 1 }) }),
};

describe.each(STORES)('on the %s store', (store) => {
  const setup = (flow: FakeFlow, opts: ToyOptions & { timeout?: number } = {}) =>
    fakeToy({ toy: flow }, { ...opts, store });

  describe('steps and checkpoints', () => {
    test("the scenario's routes are followed; each step's data committed", async () => {
      const { t, executor } = await setup(
        fakeFlow('check', { check, fix }, { check: { ok: END, bad: 'fix' }, fix: 'check' }),
        {
          script: {
            agents: {
              check: [
                { verdict: 'bad', note: 'broken' },
                { verdict: 'ok', note: '' },
              ],
            },
          },
        },
      );

      const { end: ending, ran, state } = await drive(t, executor());

      expect(ran).toEqual(['check', 'fix', 'check']);
      expect(ending).toMatchObject({ status: 'done', ending: { result: 'done', node: 'check' } });
      expect(state).toMatchObject({ check: { verdict: 'ok', note: '' }, fix: '[dry-run] text' });
      expect(t.runner.prompts('fix')).toEqual(['Fix: broken']);
      expect(t.store.lastCheckpoint(ending.run)).toMatchObject({ node: 'end', position: null });
      expect(t.store.getRun(ending.run)).toMatchObject({ status: 'done', ending: { result: 'done', node: 'check' } });
      const gotos = t.events.flatMap((e) => (e.kind === 'node_finished' ? [e.goto] : []));
      expect(gotos).toEqual(['fix', 'check', 'end']);
    });

    test('the view is stored with each checkpoint; node_finished tells the limits and the stages; resume starts from the stored ones', async () => {
      const flow = fakeFlow(
        'test',
        { test: tests, fix, ask: gate },
        {
          test: { passed: END, failing: retry('fix', { max: 2, onLimit: 'ask' }) },
          fix: 'test',
          ask: { ok: 'fix', fix: 'fix', stop: end('stopped') },
        },
        {
          stages: [
            { name: 'check', nodes: ['test', 'fix'] },
            { name: 'decide', nodes: ['ask'] },
          ],
          init: (input) => ({ request: input.request }),
          summary: (s) => ({ columns: ['item'], rows: [{ cells: [String(s.request)] }] }),
        },
      );
      const { t, executor } = await setup(flow, { script: { agents: { test: [{ passed: false }] } } });
      const ex = executor();

      const waiting = await ex.start({ request: 'r', repo: t.dir });

      expect(waiting).toMatchObject({ status: 'waiting', node: 'ask' });
      const finished = t.events.flatMap((e) => (e.kind === 'node_finished' ? [e] : []));
      expect(finished[0]?.limits).toEqual([{ node: 'test', outcome: 'failing', taken: 1, max: 2 }]);
      expect(finished[0]?.stages).toEqual([
        {
          name: 'check',
          mark: 'STAGE_MARK_CURRENT',
          nodes: [
            { id: 'test', mark: 'NODE_MARK_DONE' },
            { id: 'fix', mark: 'NODE_MARK_CURRENT' },
          ],
        },
        { name: 'decide', mark: 'STAGE_MARK_AHEAD', nodes: [{ id: 'ask', mark: 'NODE_MARK_AHEAD' }] },
      ]);
      expect(t.events.find((e) => e.kind === 'run_started')).toMatchObject({
        resumed: false,
        stages: [{ name: 'check', mark: 'STAGE_MARK_CURRENT' }, { name: 'decide' }],
        dry_run: true, // the toy's engine is a dry run's
      });
      const kept = t.store.lastCheckpoint(waiting.run);
      expect(kept?.view).toEqual({
        stages: [
          { name: 'check', mark: 'STAGE_MARK_BEHIND', nodes: expect.any(Array) },
          { name: 'decide', mark: 'STAGE_MARK_CURRENT', nodes: [{ id: 'ask', mark: 'NODE_MARK_CURRENT' }] },
        ],
        limits: [{ node: 'test', outcome: 'failing', taken: 3, max: 2 }],
        summary: { columns: ['item'], rows: [['r']] },
        workspace: null,
      });
      expect(kept?.position).toEqual({ flow: 'toy', node: 'ask', label: null, can_skip: false });

      t.events.length = 0;
      expect(await ex.resume(waiting.run, { choice: 'stop' })).toMatchObject({
        status: 'done',
        ending: { result: 'stopped', node: 'ask' },
      });
      expect(t.events[0]).toMatchObject({
        kind: 'run_started',
        resumed: true,
        stages: [{ mark: 'STAGE_MARK_BEHIND' }, { mark: 'STAGE_MARK_CURRENT' }],
        dry_run: true,
      });
      expect(t.events.find((e) => e.kind === 'done')).toMatchObject({ ending: 'stopped', node: 'ask' });
    });

    test("a step's label goes with node_started; a key the checkpoint gives names the run", async () => {
      const name: Work = {
        outcomes: ['done'],
        label: 'Имя',
        step: (s) => (s.do({ say: { text: 'hi' } }), { outcome: 'done', state: put(s, { key: 'NEW-1' }) }),
      };
      const { t, executor } = await setup(fakeFlow('name', { name }, { name: END }));

      const { end: ending } = await drive(t, executor());

      expect(t.events.find((e) => e.kind === 'node_started')).toMatchObject({ node: 'name', label: 'Имя' });
      expect(t.store.getRun(ending.run)?.key).toBe('NEW-1');
    });

    test("a run keeps the engine's mode (--dry-run or not); run_started says it at the start and at a resume", async () => {
      for (const dryRun of [true, false]) {
        const { t, executor } = await setup(fakeFlow('gate', { gate }, { gate: END }), { dryRun });
        const ex = executor();

        const waiting = await ex.start({ request: 'r', repo: t.dir });
        expect(t.store.getRun(waiting.run)?.dry_run).toBe(dryRun);
        expect(await ex.resume(waiting.run, { choice: 'ok' })).toMatchObject({ status: 'done' });

        const started = t.events.flatMap((e) => (e.kind === 'run_started' ? [[e.resumed, e.dry_run]] : []));
        expect(started).toEqual([
          [false, dryRun],
          [true, dryRun],
        ]);
        expect(t.store.getRun(waiting.run)?.dry_run).toBe(dryRun); // kept as it was
      }
    });

    test('a step that fails (ERROR_REASON_NODE_FAILED, an outcome nothing routes) fails the run at the node, resumable', async () => {
      let broken = true;
      const flaky: Work = {
        outcomes: ['ok'],
        step: (s) =>
          broken
            ? { outcome: 'failed', state: s.state, error: 'the tool is missing' }
            : { outcome: 'ok', state: s.state },
      };
      const { t, executor } = await setup(fakeFlow('flaky', { flaky }, { flaky: { ok: END } }));
      const ex = executor();

      const failed = await ex.start({ repo: t.dir });
      expect(failed).toMatchObject({ status: 'failed', node: 'flaky', error: 'flaky: failed: the tool is missing' });
      expect(t.store.getRun(failed.run)).toMatchObject({
        status: 'failed',
        error: 'flaky: failed: the tool is missing',
      });
      broken = false;
      expect(await ex.resume(failed.run)).toMatchObject({ status: 'done' });
    });
  });

  describe('checkpoints off the contract', () => {
    const strip = (down: Json, field: string, value?: unknown): Json => {
      const cp = down.checkpoint as Json | undefined;
      if (cp === undefined || cp.outcome === '') return down;
      const { [field]: _, ...rest } = cp;
      return { checkpoint: value === undefined ? rest : { ...rest, [field]: value } };
    };

    test('STATUS_NEXT without next, a status with next, no status: the node fails, resumable', async () => {
      const { t, fake, executor } = await setup(fakeFlow('one', { one: count, two: count }, { one: 'two', two: END }));
      const ex = executor();

      fake.tamper = (down) => strip(down, 'next');
      const first = await ex.start({ repo: t.dir });
      expect(first).toMatchObject({
        status: 'failed',
        node: 'one',
        error: 'one: scenario run: a checkpoint of STATUS_NEXT without next',
      });

      fake.tamper = (down) => strip(down, 'status', 'STATUS_DONE');
      expect(await ex.resume(first.run)).toMatchObject({
        error: 'one: scenario run: a checkpoint of STATUS_DONE with next',
      });

      fake.tamper = (down) => strip(down, 'status');
      expect(await ex.resume(first.run)).toMatchObject({ error: 'one: scenario run: a checkpoint without a status' });

      fake.tamper = undefined;
      expect(await ex.resume(first.run)).toMatchObject({ status: 'done' });
      expect(stateOf(t.store.lastCheckpoint(first.run))).toEqual({ count: 2 });
    });

    test('at a start the first checkpoint off the contract (or an action) is a refusal: nothing written', async () => {
      const { t, fake, executor } = await setup(fakeFlow('one', { one: count }, { one: END }));
      const first = (down: Json): Json => {
        const cp = down.checkpoint as Json | undefined;
        if (cp?.outcome !== '') return down;
        const { next: _, ...rest } = cp;
        return { checkpoint: rest };
      };
      fake.tamper = first;
      await expect(executor().start({ repo: t.dir })).rejects.toThrow(
        new FlowError('scenario run: a checkpoint of STATUS_NEXT without next'),
      );
      fake.tamper = (down) => ((down.checkpoint as Json | undefined)?.outcome === '' ? { action: { say: {} } } : down);
      await expect(executor().start({ repo: t.dir })).rejects.toThrow(
        new FlowError('scenario run: a start answered with an action'),
      );
      expect(t.store.listRuns()).toEqual([]);
    });
  });

  describe('skips', () => {
    test("the node's own predicate and --skip: the scenario passes the step by, no node_started for it", async () => {
      const maybe: Work = { ...fix, skip: (_, input) => input.request !== 'go' };
      const flow = fakeFlow(
        'maybe',
        { maybe, always: fix, last: fix },
        { maybe: { done: 'always', skipped: 'always' }, always: { done: 'last', skipped: 'last' }, last: END },
      );

      const plain = await setup(flow);
      expect((await drive(plain.t, plain.executor())).ran).toEqual(['always', 'last']);
      const started = plain.t.events.flatMap((e) => (e.kind === 'node_started' ? [e.node] : []));
      expect(started).toEqual(['always', 'last']);

      const skipped = await setup(flow, { skip: ['always'] });
      const { end: ending, ran } = await drive(skipped.t, skipped.executor(), [], { request: 'go' });
      expect(ran).toEqual(['maybe', 'last']);
      expect(skipped.t.events.find((e) => e.kind === 'node_finished' && e.node === 'always')).toMatchObject({
        outcome: 'skipped',
        goto: 'last',
        skipped: true,
      });
      expect(skipped.t.store.getRun(ending.run)?.skip).toEqual(['always']);
      expect(skipped.fake.sessions[0]?.open).toMatchObject({ skip: ['always'], input: { request: 'go' } });
    });

    test("--skip of a node the scenario can't pass by: the start is refused, nothing written", async () => {
      const { t, executor } = await setup(fakeFlow('a', { a: fix }, { a: { done: END } }), { skip: ['a'] });
      await expect(executor().start({ repo: t.dir })).rejects.toThrow(
        new FlowError('scenario run: --skip a: no node with a route for skipped (ERROR_REASON_INVALID_SKIP)'),
      );
      expect(t.store.listRuns()).toEqual([]);
    });

    test("the developer passes by the step at work (can_skip): aborted, skip_now instead of its result; one that can't be is refused", async () => {
      const flow = fakeFlow(
        'busy',
        { busy: fix, stuck: fix, last: fix },
        { busy: { done: 'stuck', skipped: 'last' }, stuck: { done: 'last' }, last: END },
      );
      const passing = await setup(flow);
      const asked: unknown[] = [];
      const passed = passing.executor();
      passing.t.runner.before = (call) => void (call.node === 'busy' && asked.push(passed.canSkip(), passed.skip()));

      const { ran, state } = await drive(passing.t, passed);

      expect(ran).toEqual(['last']); // busy: skipped, what its agent said not written
      expect(state).toEqual({ fix: '[dry-run] text' });
      expect(asked).toEqual([true, { node: 'busy' }]); // it may be: canSkip() says so first
      expect(passing.t.events.find((e) => e.kind === 'node_finished' && e.node === 'busy')).toMatchObject({
        skipped: true,
        goto: 'last',
      });
      expect(passing.t.events).toContainEqual(new Info('busy', 'пропущен разработчиком', true));
      expect(passing.fake.ups.map((up) => Object.keys(up)[0])).toEqual(['skip_now', 'result']);

      const refusing = await setup(
        fakeFlow('stuck', { stuck: fix, last: fix }, { stuck: { done: 'last' }, last: END }),
      );
      const other = refusing.executor();
      asked.length = 0;
      refusing.t.runner.before = (call) => void (call.node === 'stuck' && asked.push(other.canSkip(), other.skip()));
      expect((await drive(refusing.t, other)).ran).toEqual(['stuck', 'last']);
      expect(asked).toEqual([false, { refused: 'шаг stuck нельзя пропустить: сценарий его не пропускает' }]);
      expect([other.canSkip(), other.skip()]).toEqual([
        false,
        { refused: 'сейчас нет шага, который можно пропустить' },
      ]);
    });

    test("Ctrl+S during the scenario's turn: an action that comes is not performed; a checkpoint that comes ends the step anyway", async () => {
      const flow = fakeFlow(
        'busy',
        { busy: fix, quick: count, last: count },
        { busy: { done: 'quick', skipped: 'quick' }, quick: { done: 'last', skipped: 'last' }, last: END },
      );
      const { t, fake, executor } = await setup(flow);
      const ex = executor();
      fake.beforeDown = (down) => {
        const cp = down.checkpoint as Json | undefined;
        const next = (cp?.next as Json | undefined)?.node;
        if (down.action !== undefined || next === 'last') ex.skip();
      };

      const { ran, state } = await drive(t, ex);

      expect(t.runner.calls).toEqual([]); // busy's agent never ran
      expect(ran).toEqual(['quick', 'last']);
      expect(state).toEqual({ count: 2 });
      expect(t.events).toContainEqual(new Info('busy', 'пропущен разработчиком', true));
      expect(t.events).toContainEqual(new Info('quick', 'шаг завершился раньше, чем его пропустили', true));
    });
  });

  describe('the session', () => {
    test("a form ends the session; resume opens a new one with the last checkpoint's position and data", async () => {
      const { t, fake, executor } = await setup(fakeFlow('count', { count, gate }, { count: 'gate', gate: END }));
      const ex = executor();

      const waiting = await ex.start({ request: 'r', repo: t.dir });
      expect(waiting).toMatchObject({ status: 'waiting', node: 'gate' });
      expect(fake.sessions).toHaveLength(1);
      expect(fake.sessions[0]?.ended).toBe(true); // musher closed its side
      const kept = t.store.lastCheckpoint(waiting.run);

      expect(await ex.resume(waiting.run, { choice: 'ok' })).toMatchObject({ status: 'done' });
      expect(fake.sessions).toHaveLength(2);
      expect(fake.sessions[1]?.open).toEqual({
        run: waiting.run,
        input: { request: 'r', repo: t.dir },
        flow: 'toy',
        skip: [],
        routes: [],
        resume: {
          position: { flow: 'toy', node: 'gate', can_skip: true }, // its one route takes "skipped" too
          data: Buffer.from(kept?.data ?? new Uint8Array()).toString('base64'),
        },
      });
      expect(stateOf(t.store.lastCheckpoint(waiting.run))).toEqual({ count: 1 }); // the data went on from there
    });

    test("the scenario's turn is timed: past the timeout the process is stopped, the run fails resumable; musher's own work doesn't count", async () => {
      const slow: Work = {
        outcomes: ['done'],
        step: (s) => {
          const r = s.do({ exec: { argv: ['sleep', '0.5'], in_dry_run: true } }).exec as Json;
          return { outcome: 'done', state: put(s, { code: r.exit_code }) };
        },
      };
      const { t, fake, executor } = await setup(
        fakeFlow('slow', { slow, after: count }, { slow: 'after', after: END }),
        {
          timeout: 0.2,
        },
      );
      let hang = true;
      fake.beforeDown = (down) => {
        const next = ((down.checkpoint as Json | undefined)?.next as Json | undefined)?.node;
        if (hang && next === 'after') return new Promise<void>(() => undefined);
      };
      const ex = executor();

      const failed = await ex.start({ repo: t.dir });
      expect(failed).toMatchObject({
        status: 'failed',
        node: 'slow',
        error: 'slow: scenario run: run: no answer in 0s — the scenario is stopped',
      });
      expect(fake.alive).toBe(false);

      hang = false;
      expect(await ex.resume(failed.run)).toMatchObject({ status: 'done' });
      expect(fake.alive).toBe(true); // a fresh process
      expect(stateOf(t.store.lastCheckpoint(failed.run))).toEqual({ code: 0, count: 1 });
    });

    test("remarks: sent on musher's turn, one during the scenario's turn waits for the next; a checkpoint takes them, the rest go again in the next session", async () => {
      const ask: Work = {
        outcomes: ['ok'],
        step: (s) => (s.do({ ask: { title: 'Ask', choices: [{ name: 'ok' }] } }), { outcome: 'ok', state: s.state }),
      };
      const { t, fake, executor } = await setup(
        fakeFlow('one', { one: fix, two: fix, ask }, { one: 'two', two: 'ask', ask: END }),
      );
      let deliver: ((text: string) => void) | null = null;
      const ex = executor(undefined, {
        remarks: (d) => {
          deliver = d;
          return () => (deliver = null);
        },
      });
      t.runner.before = (call) => {
        if (call.node === 'one') deliver?.('keep it short');
      };
      fake.beforeDown = (down) => {
        const cp = down.checkpoint as Json | undefined;
        const next = (cp?.next as Json | undefined)?.node;
        if (cp?.outcome === 'done' && next === 'two') deliver?.('and polite');
        if (next === 'ask') deliver?.('no emoji');
      };

      const waiting = await ex.start({ repo: t.dir });
      expect(waiting).toMatchObject({ status: 'waiting', node: 'ask' });
      const kinds = (fake.sessions[0]?.ups ?? []).map((up) =>
        up.remark ? `remark ${String((up.remark as Json).text)}` : Object.keys(up)[0],
      );
      expect(kinds).toEqual(['remark keep it short', 'result', 'remark and polite', 'result', 'remark no emoji']);
      const run = t.store.getRun(waiting.run);
      expect(run?.remarks).toEqual(['no emoji']); // sent, but no committed checkpoint took it
      expect(stateOf<Json>(t.store.lastCheckpoint(waiting.run)).remarks).toEqual(['keep it short', 'and polite']);

      expect(await ex.resume(waiting.run, { choice: 'ok' })).toMatchObject({ status: 'done' });
      expect(fake.sessions[1]?.ups.map((up) => Object.keys(up)[0])).toEqual(['remark', 'result']);
      expect(t.store.getRun(waiting.run)?.remarks).toEqual([]);
      expect(stateOf<Json>(t.store.lastCheckpoint(waiting.run)).remarks).toEqual([
        'keep it short',
        'and polite',
        'no emoji',
      ]);
      const journaled = t.store
        .journal(waiting.run)
        .flatMap((e) => (e.body.kind === 'remark' ? [[e.node, e.body.text]] : []));
      expect(journaled).toEqual([
        ['one', 'keep it short'],
        ['one', 'and polite'], // the step at work when it came: its checkpoint was on the way
        ['two', 'no emoji'],
      ]);
    });
  });

  describe('pause, resume and recovery', () => {
    test('a run waits on a form; resume re-shows it, checks the answer, and goes on', async () => {
      const { t, executor } = await setup(fakeFlow('gate', { gate }, { gate: END }));
      const ex = executor();

      const waiting = await ex.start({ repo: t.dir });
      expect(waiting).toMatchObject({ status: 'waiting', node: 'gate' });
      expect(t.store.getRun(waiting.run)?.status).toBe('waiting');

      expect(await ex.resume(waiting.run)).toMatchObject({
        status: 'waiting',
        node: 'gate',
        form: { title: 'Gate', default: 'ok' },
      });
      await expect(ex.resume(waiting.run, { choice: 'nope' })).rejects.toThrow(FormError);
      await expect(ex.resume(waiting.run, { choice: 'ok', comment: 'why' })).rejects.toThrow(
        new FormError('gate: ok takes no comment'),
      );
      expect(t.store.getRun(waiting.run)?.status).toBe('waiting');
      expect(await ex.resume(waiting.run, { choice: 'fix', comment: 'shorter' })).toMatchObject({ status: 'done' });
      const form = t.store.journal(waiting.run).find((e) => e.body.kind === 'form');
      expect(form).toMatchObject({ node: 'gate', body: { title: 'Gate', choice: 'fix', comment: 'shorter' } });
    });

    test("an agent's answer is kept: a step broken after it doesn't ask again, nor journal it twice", async () => {
      let crash = true;
      const twice: Work = {
        outcomes: ['done'],
        step(s) {
          const reply = answerOf(s.do(agentCall('checker', 'one')));
          if (crash) {
            crash = false;
            throw new Error('boom');
          }
          return { outcome: 'done', state: put(s, { why: reply.answer.text }) };
        },
      };
      const { t, executor } = await setup(fakeFlow('twice', { twice }, { twice: END }));
      const ex = executor();

      const failed = await ex.start({ repo: t.dir });
      expect(failed).toMatchObject({ status: 'failed', error: 'twice: boom' });
      const done = await ex.resume(failed.run);

      expect(done).toMatchObject({ status: 'done' });
      expect(t.runner.calls).toHaveLength(1);
      expect(stateOf<Json>(t.store.lastCheckpoint(done.run)).why).toBe('[dry-run] text');
      const kinds = t.store.journal(done.run).map((e) => e.body.kind);
      expect(kinds).toEqual(['start', 'agent', 'failed', 'resumed', 'checkpoint']);
    });

    test('an agent interrupted mid-work continues its session', async () => {
      class Flaky implements AgentRunner {
        readonly calls: AgentInvocation<unknown>[] = [];
        async run<T>(call: AgentInvocation<T>, onSession: (tagged: string) => void): Promise<AgentReply<T>> {
          this.calls.push(call as AgentInvocation<unknown>);
          onSession('anthropic:s-1'); // known from the first message
          if (this.calls.length === 1) throw new AgentRunError(call.label, 'container died');
          return { value: { text: 'ok' } as T, text: 'ok', sessionId: 'anthropic:s-1', costUsd: 0 };
        }
      }
      const runner = new Flaky();
      const { t, executor } = await setup(fakeFlow('fix', { fix }, { fix: END }));
      const ex = executor(undefined, { runner });

      const failed = await ex.start({ repo: t.dir });
      expect(failed).toMatchObject({ status: 'failed', node: 'fix', error: 'fix: writer: container died' });
      expect(await ex.resume(failed.run)).toMatchObject({ status: 'done' });

      expect(runner.calls.map((c) => [c.resume, c.continuePrompt])).toEqual([
        [null, null],
        ['anthropic:s-1', INTERRUPTED],
      ]);
    });

    test("an agent's failure names its step once: a call labelled as the step isn't named again", async () => {
      class Broken implements AgentRunner {
        async run<T>(call: AgentInvocation<T>): Promise<AgentReply<T>> {
          throw new AgentRunError(call.label, 'the canned answer doesn\'t fit the schema:\n✖ Unrecognized key: "x"');
        }
      }
      const write: Work = {
        outcomes: ['done'],
        step: (s) => (s.do(agentCall('writer', 'Write.', { label: 'write' })), { outcome: 'done', state: s.state }),
      };
      const { t, executor } = await setup(fakeFlow('write', { write }, { write: END }));

      const failed = await executor(undefined, { runner: new Broken() }).start({ repo: t.dir });
      expect(failed).toMatchObject({
        status: 'failed',
        node: 'write',
        error: 'write: the canned answer doesn\'t fit the schema:\n✖ Unrecognized key: "x"',
      });
    });

    test('an abort interrupts the run between its steps; resume goes on', async () => {
      const controller = new AbortController();
      const stop: Work = { outcomes: ['done'], step: (s) => (controller.abort(), { outcome: 'done', state: s.state }) };
      const { t, executor } = await setup(fakeFlow('stop', { stop, last: fix }, { stop: 'last', last: END }));

      const interrupted = await executor(undefined, { signal: controller.signal }).start({ repo: t.dir });
      expect(interrupted).toMatchObject({ status: 'interrupted', node: 'last' });
      expect(t.store.getRun(interrupted.run)?.status).toBe('interrupted');

      expect(await executor().resume(interrupted.run)).toMatchObject({ status: 'done' });
    });
  });

  describe('refusals and failures', () => {
    test('a resume the scenario refuses before its first answer (ERROR_REASON_INVALID_STATE) leaves the run as it was', async () => {
      const { t, fake, executor } = await setup(
        fakeFlow('gate', { gate, last: fix }, { gate: { ok: 'last', fix: 'last', stop: END }, last: END }),
      );
      const ex = executor();
      const waiting = await ex.start({ repo: t.dir });
      const before = t.store.getRun(waiting.run);

      const flow = fake.flows.toy as FakeFlow;
      const changed: FakeNode = { ...(flow.nodes.gate as FakeNode), routes: nodeRouting({ ok: END }) };
      fake.flows.toy = { ...flow, nodes: { ...flow.nodes, gate: changed } };
      await expect(ex.resume(waiting.run, { choice: 'ok' })).rejects.toThrow(
        /^прогон run-\S+ не продолжить: scenario run: the graph of toy changed since the run started \(ERROR_REASON_INVALID_STATE\)$/,
      );
      expect(t.store.getRun(waiting.run)).toEqual(before as NonNullable<typeof before>);
      expect(t.events.filter((e) => e.kind === 'run_started')).toHaveLength(1);
      expect(t.store.getProgress(waiting.run, 'gate', 'ask:1')).toMatchObject({ form: { title: 'Gate' } });
      expect(t.store.getProgress(waiting.run, 'gate', 'ask:1')).not.toHaveProperty('decision');

      fake.flows.toy = flow;
      expect(await ex.resume(waiting.run, { choice: 'ok' })).toMatchObject({ status: 'done' });
    });

    test('a resume whose session fails otherwise before its first answer: the run fails at the node, the answer kept', async () => {
      const { t, fake, executor } = await setup(fakeFlow('gate', { gate }, { gate: END }));
      const ex = executor();
      const waiting = await ex.start({ repo: t.dir });

      fake.beforeDown = () => {
        throw new Error('disk full');
      };
      expect(await ex.resume(waiting.run, { choice: 'ok' })).toMatchObject({
        status: 'failed',
        node: 'gate',
        error: 'gate: disk full',
      });
      expect(t.store.getProgress(waiting.run, 'gate', 'ask:1')).toMatchObject({ decision: { choice: 'ok' } });

      fake.beforeDown = undefined;
      expect(await ex.resume(waiting.run)).toMatchObject({ status: 'done' });
    });

    test('an unknown flow at a start is refused, nothing written', async () => {
      const { t, session } = await setup(fakeFlow('one', { one: count }, { one: END }));
      await expect(t.executor('ghost', session).start({ repo: t.dir })).rejects.toThrow(
        new FlowError('scenario run: no flow ghost (ERROR_REASON_UNKNOWN_FLOW)'),
      );
      expect(t.store.listRuns()).toEqual([]);
    });

    test('a run stored by an older musher (the old cursor in place of a position) is listed but not resumed', async () => {
      const { t, executor } = await setup(fakeFlow('gate', { gate }, { gate: END }));
      const now = '2026-01-01T00:00:00Z';
      const run = {
        id: 'old',
        key: null,
        flow: 'toy',
        scenario: null,
        status: 'failed' as const,
        ending: null,
        error: 'x',
        waiting: null,
        skip: [],
        routes: [],
        dry_run: null,
        request: '',
        repo: t.dir,
        worktrees: [],
        remarks: [],
        created: now,
        updated: now,
      };
      const view = { stages: [], limits: [], summary: null, workspace: null };
      t.store.createRun(run, new Uint8Array(), { node: 'gate', counters: {}, stack: [] } as never, view);

      await expect(executor().resume('old')).rejects.toThrow(
        new FlowError('прогон old начат старым musher: начни новый прогон'),
      );
      expect(t.store.listRuns().map((r) => r.id)).toEqual(['old']);
    });
  });

  describe('the journal', () => {
    test('what passed through musher, in order: the start, the actions, the checkpoints, a failure', async () => {
      const work: Work = {
        outcomes: ['done'],
        step(s) {
          s.do({ say: { text: 'working', level: 'LEVEL_WARNING' } });
          const r = s.do({ exec: { argv: ['make', 'lint'] } }).exec as Json;
          const a = answerOf(s.do(agentCall('checker', 'Check it.', { output_schema: VERDICT }))).answer;
          return { outcome: 'done', state: put(s, { lint: r.exit_code, verdict: a.verdict, key: 'ABC-1' }) };
        },
      };
      const { t, executor } = await setup(fakeFlow('work', { work, gate }, { work: 'gate', gate: END }), {
        script: { commands: { work: { stdout: 'x.go:1: bad\n2 issues', exit_code: 2 } } },
      });
      const ex = executor();

      const { end: ending } = await drive(t, ex, [{ choice: 'ok' }], { request: 'do it' });
      expect(ending).toMatchObject({ status: 'done' });

      const lines = t.store.journal(ending.run).map((e) => [e.node, e.body]);
      expect(lines).toEqual([
        [null, { kind: 'start', request: 'do it', repo: t.dir, flow: 'toy', key: null }],
        ['work', { kind: 'say', text: 'working', level: 'warning' }],
        [
          'work',
          { kind: 'command', command: 'make lint', exit_code: 2, output: 'x.go:1: bad\n2 issues', canned: true },
        ],
        [
          'work',
          {
            kind: 'agent',
            label: 'checker',
            agent: 'checker',
            prompt: 'Check it.',
            resume_prompt: null,
            answer: { verdict: 'ok', note: '[dry-run] note' },
          },
        ],
        ['work', { kind: 'checkpoint', outcome: 'done', skipped: false, status: 'next', next: 'gate', key: 'ABC-1' }],
        ['gate', { kind: 'form', title: 'Gate', choice: 'ok', comment: null, answers: [], values: {} }],
        ['gate', { kind: 'resumed', from: 'waiting' }],
        ['gate', { kind: 'checkpoint', outcome: 'ok', skipped: false, status: 'done', next: null, key: null }],
      ]);
    });
  });
});

test('secret-bearing effects leave a recoverable intent and ordinary replay results keep their original types', async () => {
  const { t, executor } = await fakeToy(
    { toy: fakeFlow('gate', { gate }, { gate: { ok: END, fix: END, stop: END } }) },
    {
      store: 'sqlite',
    },
  );
  const waiting = await executor().start({ repo: t.dir });
  const redactor = new Redactor();
  redactor.add(['dummy:credential']);
  const lease = RunLease.acquire(t.store, waiting.run);
  const ctx = new RunContext(
    {
      redactor,
      lease,
      runner: t.runner,
      sink: () => undefined,
      stateDir: t.dir,
      dryRun: true,
      baseRef: null,
      signal: new AbortController().signal,
      commands: {},
      commandCalls: new Map(),
      gate: async () => undefined,
    },
    'gate',
    t.dir,
  );
  try {
    const unsafe = { result: 'dummy:credential' };
    await expect(ctx.effect('external', { check: async () => undefined, perform: async () => unsafe })).rejects.toThrow(
      'registered credential',
    );
    expect(t.store.getEffect(waiting.run, 'external')).toEqual({ status: 'intent', result: null });
    await expect(ctx.effect('external', { check: async () => unsafe, perform: async () => unsafe })).rejects.toThrow(
      'registered credential',
    );
    expect(() => ctx.progress.set('typed', unsafe)).toThrow('registered credential');
    expect(t.store.getProgress(waiting.run, 'gate', 'node:typed')).toBeUndefined();
    const known = { ok: true, count: 3 };
    const op = {
      check: async () => known,
      perform: async () => {
        throw new Error('already done');
      },
    };
    expect(await ctx.effect('external', op)).toEqual(known);
    expect(await ctx.effect('external', op)).toEqual(known);
    const before = t.store.journal(waiting.run);
    t.store.claim(waiting.run, { ...t.store.owner(waiting.run)!, token: 'new-owner' }, () => false);
    expect(() => ctx.progress.set('typed', 42)).toThrow(RunLost);
    expect(() => ctx.say('stale')).toThrow(RunLost);
    await expect(ctx.effect('stale', op)).rejects.toThrow(RunLost);
    expect(t.store.getProgress(waiting.run, 'gate', 'node:typed')).toBeUndefined();
    expect(t.store.getEffect(waiting.run, 'stale')).toBeUndefined();
    expect(t.store.journal(waiting.run)).toEqual(before);
  } finally {
    lease.release();
    t.store.close();
  }
});
