/** The run's status: the snapshot from the engine's events, and what the terminal shows of it (`cli/terminal.ts`). */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { cliConfig, TerminalStatus } from '../src/cli/config.ts';
import { notifyFor, terminalOptions, TerminalReporter, terminalStatus, titleOf } from '../src/cli/terminal.ts';
import {
  AgentFinished,
  AgentModel,
  AgentStarted,
  AgentToolCall,
  Done,
  LoopProgress,
  NodeStarted,
  Paused,
  RunStarted,
  Unpaused,
  Waiting,
} from '../src/core/events.ts';
import { Engine } from '../src/engine/api.ts';
import { request } from '../src/flow/form.ts';
import { StatusTracker, type StatusSnapshot } from '../src/status/index.ts';
import { fakeFlow, FakeScenario, type Work } from './fake_scenario.ts';
import { choice, form } from './forms.ts';
import { tempDir, toy } from './toy.ts';

const gate = request('code_gate', form({ title: 'Код · db-notes', choices: [choice('approve')] }));

/** A run: started, a loop item, two agents (one with a tool call), a form, the answer, done. */
function run(): { status: StatusSnapshot; change: string }[] {
  let t = 1000;
  const tracker = new StatusTracker('ISSUE-1', { keyOf: () => 'ISSUE-1', now: () => (t += 1000) });
  const events = [
    new RunStarted('r1', 'notes', false),
    new LoopProgress('repos', 1, 2, 'db-notes'),
    new NodeStarted('review'),
    new AgentStarted('review:a', 'review-security'),
    new AgentModel('review:a', 'claude-opus-5-5', 'high'),
    new AgentStarted('review:b', 'review-errors'),
    new AgentToolCall('review:a', 'Read', 'a.go'),
    new AgentFinished('review:a', 1, 1, 0, false),
    new AgentFinished('review:b', 1, 1, 0, false),
    new Waiting('r1', 'code_gate', gate),
    new RunStarted('r1', 'notes', true),
    new Done('r1', 'done', 'mr'),
  ];
  return events.flatMap((e) => {
    const changed = tracker.apply(e);
    return changed ? [{ status: changed.status, change: changed.change }] : [];
  });
}

describe('the status snapshot', () => {
  test('working with its node, loop item and agents; waiting with the form; working again; done', () => {
    const steps = run();
    expect(steps.map((s) => [s.change, s.status.state])).toEqual([
      ['state', 'working'],
      ['node', 'working'],
      ['node', 'working'],
      ['agents', 'working'],
      ['agents', 'working'],
      ['agents', 'working'],
      ['tool', 'working'],
      ['agents', 'working'],
      ['agents', 'working'],
      ['state', 'waiting'],
      ['state', 'working'],
      ['state', 'done'],
    ]);
    const busy = steps[6]?.status;
    expect(busy?.agents).toMatchObject([
      { label: 'review:a', name: 'review-security', model: 'claude-opus-5-5 · high', tool: 'Read a.go' },
      { label: 'review:b', name: 'review-errors', tool: '' },
    ]);
    expect(busy?.loop).toEqual({ node: 'repos', index: 1, total: 2, item: 'db-notes' });
    const waiting = steps[9]?.status;
    expect([waiting?.question, waiting?.agents]).toEqual(['Код · db-notes', []]);
    expect(steps[10]?.status.question).toBeNull(); // answered
    expect(steps.at(-1)?.status).toMatchObject({
      state: 'done',
      ending: 'done',
      key: 'ISSUE-1',
      run: 'r1',
      flow: 'notes',
    });
  });

  test('paused by the developer: its agents kept; working again when it goes on', () => {
    const tracker = new StatusTracker('x');
    tracker.apply(new RunStarted('r1', 'notes', false));
    tracker.apply(new NodeStarted('code'));
    tracker.apply(new AgentStarted('code', 'coder'));
    expect(tracker.apply(new Paused('code'))).toMatchObject({
      change: 'state',
      status: { state: 'paused', node: 'code', agents: [{ label: 'code' }] },
    });
    expect(titleOf(tracker.current)).toBe('musher ⏸ пауза · code');
    expect(tracker.apply(new Unpaused('code'))?.status.state).toBe('working');
  });

  test('a dry run: as run_started says, kept in every state; the next start/resume says its own', () => {
    const tracker = new StatusTracker('x');
    expect(tracker.current.dry_run).toBe(false);
    expect(tracker.apply(new RunStarted('r1', 'notes', false, [], true))?.status.dry_run).toBe(true);
    tracker.apply(new NodeStarted('code'));
    const waiting = tracker.apply(new Waiting('r1', 'code_gate', gate))?.status;
    expect(waiting).toMatchObject({ state: 'waiting', dry_run: true });
    expect(tracker.apply(new Done('r1', 'done', 'mr'))?.status).toMatchObject({ state: 'done', dry_run: true });
    expect(tracker.apply(new RunStarted('r2', 'notes', false))?.status.dry_run).toBe(false);

    // the mode known before any event (a dry run's engine): a form shown again, with no run_started, says it
    const told = new StatusTracker('x', { dryRun: true });
    expect(told.current.dry_run).toBe(true);
    expect(told.apply(new Waiting('r1', 'code_gate', gate))?.status).toMatchObject({ state: 'waiting', dry_run: true });
  });
});

describe('the terminal', () => {
  test('tests put nothing in the terminal running them: the preload of bunfig.toml sets MUSHER_STATUS=off', () => {
    const path = join(tempDir(), 'musher.yaml');
    writeFileSync(path, 'params: {}\n');
    expect(process.env.MUSHER_STATUS).toBe('off');
    expect(cliConfig(path).status.terminal).toBe(false);
    expect(cliConfig(path, {}).status.terminal).toEqual({ title: true, progress: true, notify: 'auto', bell: true });
  });

  test('its title, progress bar, a notification and the bell — the own title back at the end', async () => {
    const out: string[] = [];
    const term = new TerminalReporter((data) => out.push(data), {
      title: true,
      progress: true,
      notify: 'osc9',
      bell: true,
    });
    for (const step of run()) term.update(step.status, step.change as never);
    await term.close();
    const all = out.join('');
    expect(all.startsWith('\x1b[22;2t\x1b]2;musher · notes\x07\x1b]9;4;3;0\x07')).toBe(true); // the title kept, then ours, busy
    expect(all).toContain('\x1b]2;musher · review · db-notes\x07');
    expect(all).toContain(
      '\x1b]2;musher ⏸ ждёт ответа · code_gate · db-notes\x07\x1b]9;4;4;100\x07\x1b]9;musher ждёт ответа: Код · db-notes\x07\x07',
    );
    expect(all).toContain('\x1b]2;musher ✓ готово\x07\x1b]9;4;0;0\x07\x1b]9;musher: готово\x07');
    expect(all.endsWith('\x1b]9;4;0;0\x07\x1b[23;2t')).toBe(true); // cleared, the terminal's title back
    expect(all).not.toContain('Read a.go'); // tool calls stay out
    const over = run().at(-1)?.status as StatusSnapshot;
    expect(titleOf({ ...over, state: 'failed', node: 'verify' })).toBe('musher ✗ упал · verify');
    expect(titleOf({ ...over, ending: 'stopped', node: 'plan_gate' })).toBe('musher ⏹ остановлен на plan_gate');
    const dry = { ...over, dry_run: true };
    expect([
      titleOf({ ...dry, state: 'working', node: 'write', loop: null }),
      titleOf({ ...dry, state: 'paused', node: 'write', loop: null }),
      titleOf({ ...dry, state: 'waiting', node: 'approve', loop: null }),
      titleOf(dry),
      titleOf({ ...dry, state: 'failed', node: 'verify' }),
      titleOf({ ...dry, state: 'interrupted', node: 'write' }),
    ]).toEqual([
      'musher [dry-run] · write',
      'musher [dry-run] ⏸ пауза · write',
      'musher [dry-run] ⏸ ждёт ответа · approve',
      'musher [dry-run] ✓ готово',
      'musher [dry-run] ✗ упал · verify',
      'musher [dry-run] ⏹ прерван · write',
    ]);
    const told: string[] = [];
    const notices = new TerminalReporter((data) => told.push(data), {
      title: false,
      progress: false,
      notify: 'osc9',
      bell: false,
    });
    notices.update({ ...dry, state: 'waiting', node: 'approve', question: 'Заметка готова' }, 'state');
    notices.update(dry, 'state');
    expect(told).toEqual([
      '\x1b]9;musher [dry-run] ждёт ответа: Заметка готова\x07',
      '\x1b]9;musher [dry-run]: готово\x07',
    ]);
    // a failure in one line: the error's first; a first line ending with a colon, with the reason under it
    const failures: string[] = [];
    const failing = new TerminalReporter((data) => failures.push(data), {
      title: false,
      progress: false,
      notify: 'osc9',
      bell: false,
    });
    const schema = "plan: the answer doesn't fit its schema:\n\n✖ Invalid input\n  → at summary";
    failing.update({ ...over, state: 'failed', node: 'plan', error: schema }, 'state');
    failing.update({ ...over, state: 'working' }, 'state');
    failing.update({ ...over, state: 'failed', node: 'write', error: 'exit 1\nmake: *** [test] Error 1' }, 'state');
    expect(failures).toEqual([
      "\x1b]9;musher упал на plan: plan: the answer doesn't fit its schema: ✖ Invalid input\x07",
      '\x1b]9;musher упал на write: exit 1\x07',
    ]);
    expect([
      notifyFor({ TERM: 'xterm-kitty' }),
      notifyFor({ TERM: 'rxvt-unicode' }),
      notifyFor({ TERM_PROGRAM: 'iTerm.app' }),
    ]).toEqual(['osc99', 'osc777', 'osc9']);
  });

  test("follows the engine's runs as any client does (subscribe), from its start to its close; a dry run's says so", async () => {
    const look: Work = {
      outcomes: ['ok'],
      step: (s) => (s.do({ ask: { title: 'Look', choices: [{ name: 'ok' }] } }), { outcome: 'ok', state: s.state }),
    };
    const fake = new FakeScenario({ w: fakeFlow('look', { look }, { look: 'end' }) });
    const t = toy(); // a dry run's engine
    const engine = await Engine.open({ settings: t.settings, store: t.store, scenario: () => fake });
    const out: string[] = [];
    const terminal = terminalStatus(engine, (data) => out.push(data), {
      title: true,
      progress: true,
      notify: null,
      bell: false,
    });

    let run = '';
    for await (const event of engine.start({ request: 'x', repo: t.dir })) run = event.run;
    await terminal.close();
    for await (const _ of engine.start({ request: 'y', repo: t.dir })); // not followed any more

    expect(out.join('')).toBe(
      '\x1b[22;2t\x1b]2;musher [dry-run] · w\x07\x1b]9;4;3;0\x07' +
        '\x1b]2;musher [dry-run] · look\x07' +
        '\x1b]2;musher [dry-run] ⏸ ждёт ответа · look\x07\x1b]9;4;4;100\x07' +
        '\x1b]9;4;0;0\x07\x1b[23;2t',
    );

    // a resume that only shows the form again (no run_started): the title says the dry run all the same
    const again: string[] = [];
    const resumed = terminalStatus(engine, (data) => again.push(data), {
      title: true,
      progress: true,
      notify: null,
      bell: false,
    });
    for await (const _ of engine.resume(run));
    await resumed.close();
    expect(again.join('')).toBe(
      '\x1b[22;2t\x1b]2;musher [dry-run] ⏸ ждёт ответа · look\x07\x1b]9;4;4;100\x07\x1b]9;4;0;0\x07\x1b[23;2t',
    );
    await engine.close();
  });

  test('what status.terminal asks for: nothing with false; notify auto by the terminal, or none', () => {
    expect(terminalOptions(false, {})).toBeNull();
    expect(terminalOptions(TerminalStatus.parse({}), { TERM: 'xterm-kitty' })).toEqual({
      title: true,
      progress: true,
      notify: 'osc99',
      bell: true,
    });
    expect(terminalOptions(TerminalStatus.parse({ notify: false, bell: false }), {})).toEqual({
      title: true,
      progress: true,
      notify: null,
      bell: false,
    });
  });
});
