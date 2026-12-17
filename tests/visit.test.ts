/**
 * A scenario's actions as musher performs them (`src/scenario/visit.ts`), against the in-process fake: agents (the
 * whole agent and its answer's schema with each call), commands, forms, git, `say`; what can't be performed fails the
 * node (strict errors) and what was done is kept for the rerun; the checkpoint, the view and `describe` as the
 * executor takes them.
 */

import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { create } from '@bufbuild/protobuf';
import { Engine } from '../src/engine/api.ts';
import { newOwner, RunLost } from '../src/engine/lease.ts';
import { AgentRunError } from '../src/provider/base.ts';
import { CheckpointSchema, NodeMark, ScenarioService, StageMark, Status } from '../src/scenario/protocol.ts';
import { ScenarioError } from '../src/scenario/session.ts';
import { checkpointOf, checkpointProblem, describedOf } from '../src/scenario/visit.ts';
import {
  agent,
  agentCall,
  answerOf,
  call,
  FakeScenario,
  fakeToy,
  passing,
  type FakeFlow,
  type FakeNode,
  type Step,
} from './fake_scenario.ts';
import { END, nodeRouting } from './routes.ts';
import { drive, STORES, toy, type ToyOptions } from './toy.ts';

type Json = Record<string, unknown>;

const DONE = nodeRouting(END);

/** A toy over the fake's flows: its executor of a flow. */
const setup = (flows: Record<string, FakeFlow>, opts: ToyOptions = {}) => fakeToy(flows, opts);

/** The node's state with `fields` set. */
function put(s: Step, fields: Json): Json {
  return { ...s.state, ...fields };
}

/** A flow of one node. */
function one(id: string, node: FakeNode): Record<string, FakeFlow> {
  return { main: { start: id, nodes: { [id]: node } } };
}

const TITLE = {
  type: 'object',
  properties: { title: { type: 'string' } },
  required: ['title'],
  additionalProperties: false,
};

describe('agents', () => {
  test('a scenario presents a checked answer through Markdown while the machine answer stays available', async () => {
    const presented: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        const reply = answerOf(
          s.do(
            agentCall('writer', 'Write a title', {
              output_schema: TITLE,
              scenario_presentation: true,
            }),
          ),
        );
        s.do({ say: { text: '## Safe division', markdown: true } });
        return { outcome: 'done', state: put(s, { note: reply.answer }) };
      },
    };
    const { t, executor } = await setup(one('note', presented), {
      script: { agents: { note: { title: 'Safe division' } } },
    });
    const { end, state } = await drive(t, executor());
    expect(end).toMatchObject({ status: 'done' });
    expect(state).toEqual({ note: { title: 'Safe division' } });
    expect(t.runner.calls[0]?.scenarioPresentation).toBe(true);
    expect(t.events.filter((e) => e.kind === 'agent_text' && e.audience === 'scenario')).toEqual([
      expect.objectContaining({ text: JSON.stringify({ title: 'Safe division' }, null, 2) }),
    ]);
    expect(t.events.find((e) => e.kind === 'info' && e.source === 'note')).toMatchObject({
      text: '## Safe division',
      markdown: true,
    });
  });

  test('the agent comes whole with its call: the spec from it, the prompt as sent, the answer checked by its schema', async () => {
    const note: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        const writer = agent('writer', { effort: 'EFFORT_HIGH', timeout: 60, read_only: true });
        const reply = answerOf(
          s.do({
            agents: {
              calls: [
                call('writer', `Write on ${s.input.request}.`, { agent: writer, label: 'note', output_schema: TITLE }),
              ],
            },
          }),
        );
        return { outcome: 'done', state: put(s, { note: reply.answer, session: reply.session }) };
      },
    };
    const { t, executor } = await setup(one('note', note), {
      script: { agents: { note: { title: 'Safe division' } } },
    });

    const { end, state } = await drive(t, executor(), [], { request: 'division' });

    expect(end).toMatchObject({ status: 'done' });
    expect(t.runner.calls).toHaveLength(1);
    expect(t.runner.calls[0]).toMatchObject({
      node: 'note',
      label: 'note',
      prompt: 'Write on division.',
      cwd: t.dir, // the run's repo
      resume: null,
      spec: {
        name: 'writer',
        description: 'writer',
        prompt: 'You are writer.',
        provider: 'anthropic',
        model: 'm',
        tools: ['Read', 'Edit'],
        effort: 'high',
        timeout: 60,
        sandbox: 'read',
      },
    });
    expect(t.runner.calls[0]?.output?.json).toEqual(TITLE);
    expect(state).toEqual({ note: { title: 'Safe division' }, session: 'anthropic:dry-note' });
    expect(t.events.find((e) => e.kind === 'agent_prompt')).toMatchObject({
      agent: 'note',
      name: 'writer',
      node: 'note',
      prompt: 'Write on division.',
      resume_prompt: null,
    });
  });

  test("a call musher can't make fails the node before any agent starts: no schema, a schema outside the strict form, no label, no provider", async () => {
    const cases: [Json, string][] = [
      [{ output_schema: undefined }, 'agent call "writer": no output_schema'],
      [
        { output_schema: { type: 'object', properties: { a: { type: 'string' } } } },
        "writer: the answer schema isn't strict: $: additionalProperties must be false; $.a: not required",
      ],
      [{ label: '' }, 'agent call of "writer": no label'],
      [{ agent: agent('writer', { provider: 'PROVIDER_UNSPECIFIED' }) }, 'writer: agent "writer": no provider'],
    ];
    for (const [more, error] of cases) {
      const bad: FakeNode = {
        outcomes: ['done'],
        routes: DONE,
        step: (s) => {
          s.do({ agents: { calls: [call('a', 'fine'), call('writer', 'x', more)] } });
          return { outcome: 'done', state: s.state };
        },
      };
      const { t, executor } = await setup(one('bad', bad));
      const { end } = await drive(t, executor());
      expect(end).toMatchObject({ status: 'failed', node: 'bad', error: `bad: ${error}` });
      expect(t.runner.calls.map((c) => c.label)).toEqual([]);
    }
  });

  test('an answer off its schema fails the node; nothing of it is journaled', async () => {
    const check: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step: (s) => (s.do(agentCall('checker', 'check', { output_schema: TITLE })), { outcome: 'done', state: s.state }),
    };
    const { t, executor } = await setup(one('check', check), { script: { agents: { check: { title: 3 } } } });

    const { end } = await drive(t, executor());

    expect(end).toMatchObject({
      status: 'failed',
      node: 'check',
      error: expect.stringContaining("check: checker: the canned answer doesn't fit the schema"),
    });
    expect(t.store.journal(end.run).map((e) => e.body.kind)).toEqual(['start', 'failed']);
  });

  test("several calls: the results in the calls' order; one failing — the others' answers kept, the node fails, a resume asks only it", async () => {
    const reviews: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        const r = s.do({
          agents: { calls: [call('a', 'A'), call('b', 'B', { output_schema: TITLE }), call('c', 'C')] },
        });
        return { outcome: 'done', state: put(s, { answers: [0, 1, 2].map((i) => answerOf(r, i).answer) }) };
      },
    };
    const { t, executor } = await setup(one('reviews', reviews), { script: { agents: { b: { title: 'T' } } } }); // by the agent
    let failing = new Set(['b', 'c']);
    t.runner.before = (c) => {
      if (failing.has(c.label)) throw new AgentRunError(c.label, 'container died');
    };
    const ex = executor();

    const { end } = await drive(t, ex);
    expect(end).toMatchObject({
      status: 'failed',
      node: 'reviews',
      error: 'reviews: b: container died (also failed: c: container died)',
    });
    expect(t.store.getProgress(end.run, 'reviews', 'agent-call:["a",1]')).toMatchObject({
      reply: { value: { text: '[dry-run] text' } },
    });
    expect(t.store.getProgress(end.run, 'reviews', 'agent-call:["b",1]')).toBeUndefined();

    failing = new Set();
    t.runner.calls.length = 0;
    expect(await ex.resume(end.run)).toMatchObject({ status: 'done' });
    expect(t.runner.calls.map((c) => c.label).sort()).toEqual(['b', 'c']);
    expect(t.store.getProgress(end.run, 'reviews', 'agent-call:["a",1]')).toBeUndefined(); // dropped at the commit
  });

  test.each(STORES)(
    '%s: scenario-local correction recovers a cached rejected answer without clearing effects',
    async (store) => {
      let canRepair = false;
      const feedback = 'Quote the finding exactly; correct the report only, do not repeat completed work.';
      const node: FakeNode = {
        outcomes: ['done'],
        routes: DONE,
        step(s) {
          const first = answerOf(s.do(agentCall('coder', 'Implement the fix', { output_schema: TITLE, label: 'fix' })));
          let report = first.answer as Json;
          if (report.title !== 'exact finding') {
            // The old scenario failed after the engine had saved this schema-valid answer.
            if (!canRepair) throw new Error('finding must match exactly');
            report = answerOf(
              s.do(
                agentCall('coder', feedback, {
                  output_schema: TITLE,
                  label: 'fix',
                  resume: first.session,
                  resume_prompt: feedback,
                }),
              ),
            ).answer as Json;
            if (report.title !== 'exact finding') throw new Error('finding must match exactly');
          }
          return { outcome: 'done', state: put(s, { report }) };
        },
      };
      const { t, executor } = await setup(one('fix', node), {
        store,
        script: { agents: { fix: [{ title: 'shortened' }, { title: 'exact finding' }] } },
      });
      const { end } = await drive(t, executor());
      expect(end.status).toBe('failed');
      const original = t.store.getProgress(end.run, 'fix', 'agent-call:["fix",1]');
      expect(original).toMatchObject({ reply: { value: { title: 'shortened' } } });
      const effect = { status: 'done', result: { commit: 'already-done' } } as const;
      t.store.setEffect(end.run, 'completed-work', effect);
      t.store.setProgress(end.run, 'fix', 'node:unrelated', { done: true });

      canRepair = true;
      t.runner.before = (c) => {
        if (c.prompt === feedback) throw new AgentRunError(c.label, 'correction temporarily unavailable');
      };
      expect(await executor().resume(end.run)).toMatchObject({ status: 'failed' });
      expect(t.store.getProgress(end.run, 'fix', 'agent-call:["fix",1]')).toEqual(original);
      expect(t.store.getProgress(end.run, 'fix', 'node:unrelated')).toEqual({ done: true });
      expect(t.store.getEffect(end.run, 'completed-work')).toEqual(effect);

      t.runner.before = undefined;
      expect(await executor().resume(end.run)).toMatchObject({ status: 'done' });
      expect(t.runner.calls.map((c) => c.prompt)).toEqual(['Implement the fix', feedback, feedback]);
      for (const call of t.runner.calls.slice(1)) {
        expect(call.resume).toBe('anthropic:dry-fix');
        expect(call.continuePrompt).toBe(feedback);
      }
      expect(t.store.getEffect(end.run, 'completed-work')).toEqual(effect);
      expect(t.store.getProgress(end.run, 'fix', 'agent-call:["fix",1]')).toBeUndefined(); // normal checkpoint cleanup only
      t.store.close();
    },
  );

  test.each(STORES)('%s: duplicate labels and literal suffixes keep separate replies across resume', async (store) => {
    let fail = true;
    const work: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        const r = s.do({
          agents: {
            sequential: true,
            calls: [call('x', 'one'), call('x', 'two'), call('x', 'three', { label: 'x#2' })],
          },
        });
        if (fail) throw new Error('again');
        const answers = [0, 1, 2].map((i) => answerOf(r, i).answer.text);
        if (answers.join() !== '1,2,3') throw new Error('replayed a different call');
        return { outcome: 'done', state: s.state };
      },
    };
    const { t, executor } = await setup(one('check', work), {
      store,
      script: { agents: { check: [{ text: '1' }, { text: '2' }, { text: '3' }] } },
    });
    try {
      const { end } = await drive(t, executor());
      expect(end.status).toBe('failed');
      fail = false;
      expect((await executor().resume(end.run)).status).toBe('done');
      expect(t.runner.prompts('check')).toEqual(['one', 'two', 'three']);
    } finally {
      t.store.close();
    }
  });

  test('legacy progress reuses a plain label but refuses a slot that might belong to another call', async () => {
    const work: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        s.do(agentCall('x', 'plain'));
        s.do(agentCall('x', 'second'));
        return { outcome: 'done', state: s.state };
      },
    };
    const { t, executor } = await setup(one('check', work));
    t.runner.before = () => {
      throw new Error('offline');
    };
    const { end } = await drive(t, executor());
    const cached = { reply: { value: { text: 'old' }, sessionId: null, costUsd: null, text: 'old' } };
    t.store.setProgress(end.run, 'check', 'agent:x', cached);
    t.store.setProgress(end.run, 'check', 'agent:x#2', cached);
    t.runner.before = undefined;
    expect(await executor().resume(end.run)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('ambiguous legacy agent progress'),
    });
    expect(t.runner.prompts('check')).toEqual(['plain']);
  });

  test('leaves_no_files serializes overlapping work through symlinks, with independent agents still parallel', async () => {
    const work: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        const ws = (s.do({ git: { worktree: { name: 'L-2', branch: 'L-2' }, cwd: '/work/lint' } }).git as Json)
          .worktree as Json;
        const root = String(ws.workdir);
        const child = join(root, 'nested');
        const link = join(s.input.repo, 'link');
        mkdirSync(join(s.input.repo, 'independent'), { recursive: true });
        mkdirSync(child, { recursive: true });
        if (!existsSync(link)) symlinkSync(child, link);
        const replies = s.do({
          agents: {
            calls: [
              call('cleaner', 'cleanup', { label: 'check', cwd: root, leaves_no_files: true }),
              call('writer', 'write', { cwd: link }),
              call('independent', 'parallel', { label: 'check', cwd: join(s.input.repo, 'independent') }),
            ],
          },
        });
        const title = [0, 1, 2].map((i) => answerOf(replies, i).answer.text).join();
        s.do({ ask: { title, choices: [{ name: 'ok' }] } });
        return { outcome: 'done', state: s.state };
      },
    };
    const { t, executor } = await setup(one('lint', work), {
      script: { agents: { cleaner: { text: 'first' }, writer: { text: 'second' }, independent: { text: 'third' } } },
    });
    const { end } = await drive(t, executor());
    expect(end).toMatchObject({ status: 'waiting', form: { title: 'first,second,third' } });
    expect(t.runner.prompts('lint')).toEqual(['parallel', 'cleanup', 'write']);
    expect(t.store.getProgress(end.run, 'lint', 'agent-call:["check",1]')).toMatchObject({
      reply: { value: { text: 'first' } },
    });
    expect(t.store.getProgress(end.run, 'lint', 'agent-call:["check",2]')).toMatchObject({
      reply: { value: { text: 'third' } },
    });
    expect(existsSync(join(t.dir, 'link', 'writer.txt'))).toBe(true);
  });

  test('leaves_no_files skips cleanup after losing the lease', async () => {
    const work: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        const ws = (s.do({ git: { worktree: { name: 'L-3', branch: 'L-3' }, cwd: '/work/lint' } }).git as Json)
          .worktree as Json;
        s.do(agentCall('lint', 'lint', { cwd: ws.workdir, leaves_no_files: true }));
        return { outcome: 'done', state: s.state };
      },
    };
    const { t, executor } = await setup(one('lint', work));
    let path = '';
    t.runner.before = ({ cwd }) => {
      const row = t.store.listRuns()[0]!;
      t.store.claim(row.id, newOwner(), () => false);
      path = join(cwd, 'other-owner.txt');
      writeFileSync(path, 'keep');
      throw new Error('stale');
    };
    await expect(drive(t, executor())).rejects.toThrow(RunLost);
    expect(existsSync(path)).toBe(true);
  });

  test('leaves_no_files: what the agent added is removed', async () => {
    const lint: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        const ws = (s.do({ git: { worktree: { name: 'L-1', branch: 'L-1' }, cwd: '/work/lint' } }).git as Json)
          .worktree as Json;
        s.do(agentCall('writer', 'lint', { label: 'lint', cwd: String(ws.workdir), leaves_no_files: true }));
        return { outcome: 'done', state: put(s, { workspace: ws }) };
      },
    };
    const { t, executor } = await setup(one('lint', lint));
    const { state } = await drive(t, executor());
    const workdir = String((state.workspace as Json).workdir);
    expect(existsSync(join(workdir, 'lint.txt'))).toBe(false); // the dry-run writer's file
    expect(t.events.some((e) => e.kind === 'info' && e.text === 'lint оставил файлы, удалены: lint.txt')).toBe(true);
  });
});

describe('commands', () => {
  test('real exec emits output between start and finish and preserves its result and journal', async () => {
    const command: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        const result = s.do({
          exec: { argv: ['/bin/sh', '-c', 'printf "out\\n"; printf "err\\n" >&2; exit 3'], in_dry_run: true },
        }).exec;
        return { outcome: 'done', state: put(s, { result }) };
      },
    };
    const { t, executor } = await setup(one('run', command));
    const { end, state } = await drive(t, executor());
    expect(end.status).toBe('done');
    const events = t.events.filter((e) => e.kind.startsWith('command_'));
    expect(events[0]?.kind).toBe('command_started');
    expect(events.at(-1)?.kind).toBe('command_finished');
    expect(events.slice(1, -1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'command_output', node: 'run', stream: 'stdout', text: 'out' }),
        expect.objectContaining({ kind: 'command_output', node: 'run', stream: 'stderr', text: 'err' }),
      ]),
    );
    const result = state.result as { output: string; exit_code: number };
    expect(result.exit_code).toBe(3);
    expect(result.output.split('\n').sort()).toEqual(['err', 'out']);
    const entries = t.store.journal(end.run).filter((entry) => entry.body.kind === 'command');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.body).toMatchObject({ ...result, canned: false });
  });
  test('quiet_output suppresses only live output, preserving failures, results and the command journal', async () => {
    const command: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        const quiet = s.do({
          exec: {
            argv: ['/bin/sh', '-c', 'printf "json\\n"; printf "error detail\\n" >&2; exit 3'],
            in_dry_run: true,
            quiet_output: true,
          },
        }).exec;
        const loud = s.do({
          exec: {
            argv: ['/bin/sh', '-c', 'printf "visible\\n"; printf "visible error\\n" >&2'],
            in_dry_run: true,
            quiet_output: false,
          },
        }).exec;
        return { outcome: 'done', state: put(s, { quiet, loud }) };
      },
    };
    const { t, executor } = await setup(one('run', command));
    const { end, state } = await drive(t, executor());
    expect(end.status).toBe('done');
    const quiet = state.quiet as { output: string; exit_code: number };
    expect(quiet.exit_code).toBe(3);
    expect(quiet.output.split('\n').sort()).toEqual(['error detail', 'json']);
    const events = t.events.filter((e) => e.kind.startsWith('command_'));
    expect(events.slice(0, 2).map((e) => e.kind)).toEqual(['command_started', 'command_finished']);
    expect(events.filter((e) => e.kind === 'command_output')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stream: 'stdout', text: 'visible' }),
        expect.objectContaining({ stream: 'stderr', text: 'visible error' }),
      ]),
    );
    expect(events.filter((e) => e.kind === 'command_output')).toHaveLength(2);
    expect(t.events).toContainEqual(expect.objectContaining({ text: 'код выхода 3' }));
    const entries = t.store.journal(end.run).filter((entry) => entry.body.kind === 'command');
    expect(entries).toHaveLength(2);
    expect(entries[0]?.body).toMatchObject({ ...quiet, canned: false });
  });

  test('every real command uses the sandbox launch with cwd, env and timeout', async () => {
    const command: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        const first = s.do({ exec: { argv: ['sh', '-c', 'printf first'], in_dry_run: true } }).exec as Json;
        const second = s.do({
          exec: {
            argv: ['guest-probe'],
            cwd: s.input.repo,
            env: { MINE: 'private-value' },
            timeout: 2,
            in_dry_run: true,
          },
        }).exec as Json;
        return { outcome: 'done', state: put(s, { first, second }) };
      },
    };
    const { t, executor } = await setup(one('command', command));
    const launches: { cwd: string; env: Readonly<Record<string, string>>; aborted: boolean }[] = [];
    const ex = executor(undefined, {
      runner: {
        run: t.runner.run.bind(t.runner),
        sandboxLaunch: async (cwd, env, signal) => {
          launches.push({ cwd, env, aborted: signal.aborted });
          return {
            name: 'test-sandbox',
            argv: (args) => (args[0] === 'guest-probe' ? ['sh', '-c', 'printf "$MINE"'] : [...args]),
            env,
          };
        },
      },
    });
    const { end, state } = await drive<{ first: Json; second: Json }>(t, ex);
    expect(state.first.output).toBe('first');
    expect(state.second.output).toBe('private-value');
    expect(launches).toEqual([
      { cwd: t.dir, env: {}, aborted: false },
      { cwd: t.dir, env: { MINE: 'private-value' }, aborted: false },
    ]);
    const journal = t.store.journal(end.run);
    expect(
      journal.some((entry) => entry.body.kind === 'command' && String(entry.body.command).includes('private-value')),
    ).toBe(false);
  });

  test('a real command fails without a sandbox launch instead of running on the host', async () => {
    const command: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        s.do({ exec: { argv: ['sh', '-c', 'touch must-not-exist'], in_dry_run: true } });
        return { outcome: 'done', state: s.state };
      },
    };
    const { t, executor } = await setup(one('command', command));
    const ex = executor(undefined, { runner: { run: t.runner.run.bind(t.runner) } });
    const { end } = await drive(t, ex);
    expect(end).toMatchObject({ status: 'failed', error: expect.stringContaining('commands require an sbx runtime') });
    expect(existsSync(join(t.dir, 'must-not-exist'))).toBe(false);
  });

  test('sandbox command uses the normal command timeout', async () => {
    const command: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        s.do({ exec: { argv: ['guest-probe'], in_dry_run: true, timeout: 1 } });
        return { outcome: 'done', state: s.state };
      },
    };
    const { t, executor } = await setup(one('command', command));
    const ex = executor(undefined, {
      runner: {
        run: t.runner.run.bind(t.runner),
        sandboxLaunch: async () => ({ name: 'test-sandbox', argv: () => ['sh', '-c', 'sleep 5'], env: {} }),
      },
    });
    const { end } = await drive(t, ex);
    expect(end).toMatchObject({ status: 'failed', error: expect.stringContaining('timed out after 1s') });
  });

  test('a canned dry-run command does not request a sandbox launch', async () => {
    const command: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        const result = s.do({ exec: { argv: ['fixture-command'] } }).exec as Json;
        return { outcome: 'done', state: put(s, { result }) };
      },
    };
    const { t, executor } = await setup(one('command', command), {
      script: { commands: { command: [{ stdout: 'canned-answer' }] } },
    });
    const ex = executor(undefined, { runner: { run: t.runner.run.bind(t.runner) } });
    const { end, state } = await drive<{ result: Json }>(t, ex);
    expect(end.status).toBe('done');
    expect(state.result.output).toBe('canned-answer');
  });
  test("a command's exit code is a result the step reads; its next attempt in a later visit says so", async () => {
    const run: FakeNode = {
      outcomes: ['ok'],
      routes: DONE,
      step(s) {
        const r = s.do({ exec: { argv: ['make', 'lint'] } }).exec as Json;
        if (r.exit_code !== 0) throw new Error(`lint failed: ${String(r.output)}`);
        return { outcome: 'ok', state: put(s, { lint: r }) };
      },
    };
    const { t, executor } = await setup(one('run', run), {
      script: { commands: { run: [{ stdout: 'x.go:1', exit_code: 2 }, { stdout: 'ok' }] } },
    });
    const ex = executor();
    const first = await drive(t, ex);
    expect(first.end).toMatchObject({ status: 'failed', error: 'run: lint failed: x.go:1' });
    expect(t.store.getProgress(first.end.run, 'run', 'node:exec:1')).toEqual({ attempt: 1, last: { exit_code: 2 } });
    expect(t.store.journal(first.end.run).map((e) => e.body)).toContainEqual(
      expect.objectContaining({ kind: 'command', output: 'x.go:1' }),
    );
    t.store.setProgress(first.end.run, 'run', 'node:exec:1', { attempt: 1, last: { stdout: 'x.go:1', exit_code: 2 } });
    expect(await ex.resume(first.end.run)).toMatchObject({ status: 'done' });
    expect(t.events.some((e) => e.kind === 'info' && e.text === 'попытка 2 (прошлая: код выхода 2)')).toBe(true);
    expect(t.store.journal(first.end.run).filter((e) => e.body.kind === 'command')).toHaveLength(2); // ran twice
  });

  test("a command that can't run fails the node; in_dry_run runs for real with the call's env, nothing of musher's own", async () => {
    const env: FakeNode = {
      outcomes: ['done'],
      routes: DONE,
      step(s) {
        const argv = ['sh', '-c', 'echo "dry=$MUSHER_DRY_RUN mine=$MINE"'];
        const own = s.do({ exec: { argv, in_dry_run: true, env: { MINE: '1' } } }).exec as Json;
        s.do({ exec: { argv: ['no-such-musher-command'], in_dry_run: true } });
        return { outcome: 'done', state: put(s, { own }) };
      },
    };
    const { t, executor } = await setup(one('env', env));
    const ex = executor();

    const { end } = await drive(t, ex);
    expect(end).toMatchObject({ status: 'failed', error: 'env: no-such-musher-command: not found' });
    expect(t.events).toContainEqual(expect.objectContaining({ kind: 'command_finished', exit_code: 0 }));

    const again = await ex.resume(end.run);
    expect(again).toMatchObject({ status: 'failed' });
    expect(t.events.some((e) => e.kind === 'info' && e.text === 'попытка 2 (прошлая не завершилась)')).toBe(true);
    const commands = t.store.journal(end.run).flatMap((e) => (e.body.kind === 'command' ? [e.body.output] : []));
    expect(commands).toEqual(['dry= mine=1', 'dry= mine=1']); // one that couldn't run: no entry, the failure only
  });
});

describe('forms and replay', () => {
  /** exec, an agent, then a form: what a node that runs again must not redo. */
  const gate: FakeNode = {
    outcomes: ['approve', 'fix'],
    routes: nodeRouting({ approve: END, fix: END }),
    step(s) {
      const stat = s.do({ exec: { argv: ['git', 'diff', '--stat'] } }).exec as Json;
      const draft = answerOf(s.do(agentCall('writer', 'draft it'))).answer;
      const d = s.do({
        ask: {
          title: 'Draft ready',
          blocks: [
            { text: String(draft.text) },
            { title: 'diff', level: 'LEVEL_WARNING', text: String(stat.output), collapsed: true },
            { title: '', text: '' },
          ],
          questions: [{ question: 'Tabs?', options: ['yes', 'no'], recommended: 1 }],
          fields: [
            { name: 'remark', label: 'What to fix', after: ['fix'] },
            { name: 'sure', type: 'FIELD_TYPE_CONFIRM', default: 'true' },
          ],
          choices: [
            { name: 'approve', label: 'ok' },
            { name: 'fix', comment: 'COMMENT_OPTIONAL', level: 'LEVEL_DANGER' },
          ],
          default: 'approve',
        },
      }).ask as Json;
      return { outcome: String(d.choice), state: put(s, { decision: d }) };
    },
  };

  test("ask: the run waits on the form; the answer runs the node again from no results — exec again, the agent's answer reused", async () => {
    const { fake, t, executor } = await setup(one('gate', gate), {
      script: {
        agents: { gate: { text: 'the draft' } },
        commands: { gate: [{ stdout: 'a.go | 2 +-' }, { stdout: 'b.go | 1 +' }] },
      },
    });
    const ex = executor();

    const answer = { choice: 'fix', answers: [{ text: 'spaces, 2' }], values: { remark: 'shorter' } };
    const { end, asked } = await drive(t, ex, [answer]);

    expect(asked[0]).toEqual({
      run: end.run,
      status: 'waiting',
      node: 'gate',
      form: {
        node: 'gate',
        title: 'Draft ready',
        blocks: [
          { title: null, level: 'info', text: 'the draft', markdown: false, collapsed: false },
          { title: 'diff', level: 'warning', text: 'a.go | 2 +-', markdown: false, collapsed: true },
        ],
        questions: [{ question: 'Tabs?', options: ['yes', 'no'], recommended: 1 }],
        fields: [
          { name: 'remark', label: 'What to fix', type: 'text', default: null, after: ['fix'] },
          { name: 'sure', label: 'sure', type: 'confirm', default: 'true', after: [] },
        ],
        choices: [
          { name: 'approve', label: 'ok', comment: 'none', level: 'info' },
          { name: 'fix', label: 'fix', comment: 'optional', level: 'danger' },
        ],
        default: 'approve',
      },
    });
    expect(end).toMatchObject({ status: 'done' });
    expect(t.runner.calls.length).toBe(1); // the second visit took the answer from the node's progress
    const results = fake.sessions[1]?.ups.map((up) => up.result as Json) ?? [];
    expect(results.map((r) => Object.keys(r)[0])).toEqual(['exec', 'agents', 'ask']);
    expect(results[0]).toEqual({ exec: { output: 'b.go | 1 +', exit_code: 0 } }); // the command ran again
    expect(results[2]).toEqual({
      ask: {
        choice: 'fix',
        answers: [{ text: 'spaces, 2' }],
        values: { remark: { text: 'shorter' }, sure: { confirm: true } }, // every field that applies, defaults filled
      },
    });
  });
});

describe('git and the log', () => {
  test("worktree, commit, push, revision, say and its loop in a dry run: a scratch repo, the run's record, no push", async () => {
    const deliver: FakeNode = {
      outcomes: ['item'],
      routes: DONE,
      step(s) {
        s.do({ say: { text: '', loop: { index: 1, total: 2, item: 'billing' } } });
        const git = (op: Json) => s.do({ git: op }).git as Json;
        const ws = git({ cwd: '/work/billing', worktree: { name: 'ABC-1', branch: 'ABC-1-x' } }).worktree as Json;
        const cwd = String(ws.workdir);
        const before = git({ cwd, revision: {} }).revision;
        const committed = git({ cwd, commit: { message: 'ABC-1 Safe division' } }).commit;
        const pushed = git({ cwd, push: { branch: String(ws.branch) } }).push;
        s.do({ say: { text: '1/2: billing', level: 'LEVEL_DANGER' } });
        return { outcome: 'item', state: put(s, { workspace: ws, before, committed, pushed }) };
      },
    };
    const { t, executor } = await setup(one('deliver', deliver));

    const { end, state } = await drive(t, executor());

    expect(end).toMatchObject({ status: 'done' });
    const ws = state.workspace as Json;
    expect(ws).toMatchObject({
      repo: join(t.settings.stateDir, 'dry-run-repos', 'billing'),
      name: 'ABC-1',
      branch: 'ABC-1-x',
    });
    expect(existsSync(String(ws.workdir))).toBe(true);
    expect(state.before).toMatchObject({ tree: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(state.committed).toEqual({ message: 'ABC-1 Safe division', committed: false }); // nothing new in the scratch repo
    expect(state.pushed).toEqual({ branch: 'ABC-1-x', pushed: false });
    expect(t.store.getRun(end.run)?.worktrees).toEqual([
      {
        repo: String(ws.repo),
        name: 'ABC-1',
        branch: 'ABC-1-x',
        workdir: String(ws.workdir),
        base_commit: String(ws.base_commit),
      },
    ]);
    expect(t.store.lastCheckpoint(end.run)?.view?.workspace).toMatchObject({
      name: 'ABC-1',
      workdir: String(ws.workdir),
    });
    expect(t.events.find((e) => e.kind === 'loop_progress')).toMatchObject({
      node: 'deliver',
      index: 1,
      total: 2,
      item: 'billing',
    });
    const said = t.events.flatMap((e) => (e.kind === 'info' && e.source === 'deliver' ? [[e.text, e.warning]] : []));
    expect(said).toEqual([['1/2: billing', true]]); // an empty text: no line, the loop only
  });

  test('a git op that fails fails the node: a commit outside a repo, a push without a branch, an op-less call', async () => {
    const cases: [Json, RegExp][] = [
      [{ commit: { message: 'x' } }, /^c: git add -A: /],
      [{ push: { branch: '' } }, /^c: no branch$/],
      [{}, /^c: scenario run: a git action without an op$/],
    ];
    for (const [op, error] of cases) {
      const c: FakeNode = {
        outcomes: ['done'],
        routes: DONE,
        step: (s) => (s.do({ git: op }), { outcome: 'done', state: s.state }),
      };
      const { t, executor } = await setup(one('c', c));
      const { end } = await drive(t, executor());
      expect(end).toMatchObject({ status: 'failed', node: 'c' });
      expect(end.status === 'failed' ? end.error : '').toMatch(error);
    }
  });
});

describe('the start and the stored view', () => {
  test("status, detail and the supervisor's view are read from the store, no scenario needed", async () => {
    const main: FakeFlow = {
      start: 'count',
      nodes: {
        count: {
          outcomes: ['done'],
          routes: DONE,
          step: (s) => ({ outcome: 'done', state: put(s, { count: Number(s.state.count) + 1 }) }),
        },
      },
      init: () => ({ key: 'ABC-1', count: 41 }),
      summary: (state) => ({ columns: ['item', 'count'], rows: [{ cells: ['billing', String(state.count)] }] }),
    };
    const fake = new FakeScenario({ main });
    const t = toy({ params: { team: 'core' } });
    const engine = await Engine.open({ settings: t.settings, scenario: () => fake, store: t.store });
    let run = '';
    for await (const event of engine.start({ request: 'x', repo: t.dir }))
      if (event.kind === 'run_started') run = event.run;

    const summary = { columns: ['item', 'count'], rows: [['billing', '42']] };
    const detail = engine.status(run);
    expect(detail).toMatchObject({ key: 'ABC-1', request: 'x', repo: t.dir, summary, workspace: null });
    expect(JSON.parse(Buffer.from(detail?.data ?? '', 'base64').toString())).toMatchObject({ state: { count: 42 } });
    const describes = fake.describes;
    const sessions = fake.sessions.length;
    expect((await engine.detail(run))?.summary).toEqual(summary);
    const view = await engine.view(run);
    expect(view).toMatchObject({ vars: { workspace: null, params: { team: 'core' } }, cwd: t.dir });
    expect(view?.vars.journal).toContain('Request: x\nKey: ABC-1');
    expect([fake.describes, fake.sessions.length]).toEqual([describes, sessions]); // read from the store
    await engine.close();
    expect(fake.closed).toBe(true); // the engine's session: it ends it
  });

  test("the node's own predicate: the scenario passes it by at the step's start, its handler never runs", async () => {
    let ran = 0;
    const plan: FakeNode = {
      ...passing('done', { done: 'work', skipped: 'work' }),
      skip: (_, input) => input.request === '',
      step: (s) => (ran++, { outcome: 'done', state: s.state }),
    };
    const work = passing('done', END);
    const { t, executor } = await setup({ main: { start: 'plan', nodes: { plan, work } } });

    expect((await drive(t, executor(), [], { request: '' })).ran).toEqual(['work']);
    expect(t.events.some((e) => e.kind === 'node_started' && e.node === 'plan')).toBe(false);
    expect(ran).toBe(0);
    expect((await drive(t, executor(), [], { request: 'go' })).ran).toEqual(['plan', 'work']);
  });
});

describe('a checkpoint and describe as the executor takes them', () => {
  const POSITION = { flow: 'f', node: 'n', canSkip: true };

  test('checkpointProblem: a status and `next` that fit', () => {
    const problem = (init: Parameters<typeof create<typeof CheckpointSchema>>[1]) =>
      checkpointProblem(create(CheckpointSchema, init));
    expect(problem({ status: Status.NEXT, next: POSITION })).toBeNull();
    expect(problem({ status: Status.DONE })).toBeNull();
    expect(problem({ status: Status.STOPPED })).toBeNull();
    expect(problem({})).toBe('a checkpoint without a status');
    expect(problem({ status: 7 as Status })).toBe('a checkpoint of an unknown status 7');
    expect(problem({ status: Status.NEXT })).toBe('a checkpoint of STATUS_NEXT without next');
    expect(problem({ status: Status.DONE, next: POSITION })).toBe('a checkpoint of STATUS_DONE with next');
    expect(problem({ status: Status.STOPPED, next: POSITION })).toBe('a checkpoint of STATUS_STOPPED with next');
  });

  test('checkpointOf: plain data — the position, the ending, the marks by name, the table by its columns', () => {
    const data = new TextEncoder().encode('opaque');
    const next = checkpointOf(
      create(CheckpointSchema, {
        outcome: 'ok',
        data,
        key: 'K-1',
        status: Status.NEXT,
        next: { ...POSITION, label: 'Эн' },
        view: {
          stages: [{ name: 's', mark: StageMark.PASSED_BY, nodes: [{ id: 'n', mark: NodeMark.SKIPPED }] }],
          limits: [{ node: 'n', outcome: 'bad', taken: 1, max: 2 }],
          summary: { columns: ['a', 'b'], rows: [{ cells: ['1'] }, { cells: ['1', '2', '3'] }] },
          workspace: { repo: '/r', name: 'w', branch: 'b', workdir: '/r/w', baseCommit: 'c' },
        },
      }),
    );
    expect(next).toEqual({
      outcome: 'ok',
      data,
      key: 'K-1',
      next: { flow: 'f', node: 'n', label: 'Эн', can_skip: true },
      ending: null,
      skipped: false,
      view: {
        stages: [{ name: 's', mark: 'STAGE_MARK_PASSED_BY', nodes: [{ id: 'n', mark: 'NODE_MARK_SKIPPED' }] }],
        limits: [{ node: 'n', outcome: 'bad', taken: 1, max: 2 }],
        summary: {
          columns: ['a', 'b'],
          rows: [
            ['1', ''],
            ['1', '2'],
          ],
        },
        workspace: { repo: '/r', name: 'w', branch: 'b', workdir: '/r/w', base_commit: 'c' },
      },
    });
    const over = checkpointOf(create(CheckpointSchema, { outcome: 'rejected', status: Status.STOPPED, skipped: true }));
    expect(over).toMatchObject({ key: null, next: null, ending: 'stopped', skipped: true });
    expect(over.view).toEqual({ stages: [], limits: [], summary: null, workspace: null });
    expect(() => checkpointOf(create(CheckpointSchema, {}))).toThrow(
      new ScenarioError('scenario run: a checkpoint without a status'),
    );
  });

  test('describedOf: the flows by name; a default flow not among them is refused', () => {
    const DescribeResponseSchema = ScenarioService.method.describe.output;
    const flows = [
      {
        name: 'a',
        start: 'x',
        nodes: [
          { id: 'x', routes: ['→ end'] },
          { id: 'y', label: 'Игрек', routes: [] },
        ],
      },
    ];
    expect(describedOf(create(DescribeResponseSchema, { defaultFlow: 'a', flows }))).toEqual({
      default: 'a',
      flows: {
        a: {
          name: 'a',
          start: 'x',
          nodes: [
            { id: 'x', label: null, routes: ['→ end'] },
            { id: 'y', label: 'Игрек', routes: [] },
          ],
        },
      },
    });
    expect(() => describedOf(create(DescribeResponseSchema, { defaultFlow: 'b', flows }))).toThrow(
      new ScenarioError('describe: the default flow "b" is not among a'),
    );
  });
});
