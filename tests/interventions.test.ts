/** The developer stepping in while agents run: who a message reaches, and the talk an agent goes through. */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { supervisorSpec, type AgentSpec } from '../src/config/agents.ts';
import { AgentText, Info, type AgentEvent, type FlowEvent } from '../src/core/events.ts';
import { EventQueue } from '../src/core/queue.ts';
import { Templates } from '../src/core/template.ts';
import { SUPERVISOR_PROMPT } from '../src/engine/supervisor_prompt.ts';
import { activity, Supervisor } from '../src/engine/supervisor.ts';
import type { AgentRun, Turn } from '../src/provider/base.ts';
import { DryRunProvider } from '../src/provider/dry_run.ts';
import { ProviderFailure } from '../src/provider/failure.ts';
import {
  CONTINUE,
  converse,
  currentAgent,
  Interventions,
  message,
  promptOf,
  watch,
  withInterventions,
  type Inbox,
  type Watched,
} from '../src/provider/interventions.ts';
import { ProviderRunner } from '../src/provider/runner.ts';
import { tempDir } from './toy.ts';

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('a message goes to every running agent or to the one named', () => {
  const hub = new Interventions();
  const security = hub.open('review-security');
  const errors = hub.open('review-errors');
  expect(hub.send('учти, что это внутренний API')).toEqual({
    to: ['review-security', 'review-errors'],
    text: 'учти, что это внутренний API',
  });
  expect(hub.send('@review-errors только про nil')).toEqual({ to: ['review-errors'], text: 'только про nil' });
  expect(hub.send('@nobody привет').to).toEqual([]);
  expect(hub.send('').to).toEqual([]); // nobody waits for a reply: an empty line is nothing
  expect(hub.send('@review-security не тебе', ['review-errors', 'nobody'])).toEqual({
    to: ['review-errors'],
    text: '@review-security не тебе',
  }); // to whom it is given: no `@` read
  hub.close('review-security', security);
  hub.close('review-errors', errors);
  expect([hub.send('эй').to, hub.running]).toEqual([[], []]);
  expect(errors.pending).toBe(3);
});

test('replies go to the agents waiting for one', async () => {
  const hub = new Interventions();
  const coder = hub.open('coder');
  hub.open('tester');
  const reply = coder.reply();
  await tick();
  expect(hub.waiting).toEqual(['coder']);
  expect(hub.send('да, так').to).toEqual(['coder']); // not the tester, still at work
  expect(await reply).toEqual(message('да, так'));
  expect(hub.waiting).toEqual([]);
});

test('a dialog ends with the task continued', async () => {
  const hub = new Interventions();
  const inbox = hub.open('coder');
  const turns: Turn[] = [];
  inbox.put('стоп'); // arrives during the first turn

  const results = await converse('do it', inbox, async (turn): Promise<Watched<string>> => {
    turns.push(turn);
    if (turns.length === 1) return { kind: 'interrupted', result: 'interrupted', message: await inbox.take() };
    if (turns.length === 2) inbox.put(''); // the developer reads the answer and sends the agent back
    return { kind: 'finished', result: `turn ${turns.length}` };
  });

  expect(turns).toEqual([{ kind: 'task', prompt: 'do it' }, { kind: 'dialog', message: 'стоп' }, { kind: 'continue' }]);
  expect(promptOf({ kind: 'dialog', message: 'стоп' })).toContain('стоп');
  expect(promptOf({ kind: 'continue' })).toBe(CONTINUE);
  expect(results.at(-1)).toBe('turn 3');
});

test('an instruction is taken into account without waiting for the developer', async () => {
  const hub = new Interventions();
  const inbox = hub.open('coder');
  const turns: Turn[] = [];
  expect(hub.instruct('coder', 'use retries')).toBe(true);
  expect(hub.instruct('tester', 'x')).toBe(false);

  const results = await converse('do it', inbox, async (turn): Promise<Watched<string>> => {
    turns.push(turn);
    return turns.length === 1
      ? { kind: 'interrupted', result: 'interrupted', message: await inbox.take() }
      : { kind: 'finished', result: 'done' };
  });

  expect(turns).toEqual([
    { kind: 'task', prompt: 'do it' },
    { kind: 'instruction', message: 'use retries' },
  ]);
  expect(promptOf({ kind: 'instruction', message: 'use $& retries' })).toContain('use $& retries');
  expect([results.at(-1), hub.waiting]).toEqual(['done', []]);
});

test('remarks go to whoever listens; with nobody listening they are kept for the first one to subscribe', () => {
  const hub = new Interventions();
  hub.remark('keep the old endpoint');
  hub.remark('  '); // nothing to say
  const got: string[] = [];
  const unsubscribe = hub.onRemark((text) => got.push(text));
  expect(got).toEqual(['keep the old endpoint']); // the kept one at once
  hub.remark(' and the old field ');
  expect(got).toEqual(['keep the old endpoint', 'and the old field']);
  unsubscribe();
  hub.remark('later');
  expect(got).toHaveLength(2);
  const next: string[] = [];
  hub.onRemark((text) => next.push(text));
  expect(next).toEqual(['later']); // kept once, delivered once
});

function spec(name: string): AgentSpec {
  return {
    name,
    description: '',
    prompt: '',
    provider: 'anthropic',
    model: 'm',
    tools: ['Read'],
    effort: null,
    timeout: null,
    sandbox: 'read',
  };
}

function run(name: string, over: Partial<AgentRun> = {}): AgentRun {
  return {
    spec: spec(name),
    prompt: 'p',
    cwd: tempDir('musher-iv-'),
    label: name,
    resume: null,
    node: name,
    output: null,
    signal: new AbortController().signal,
    instructions: '',
    launch: null,
    ...over,
  };
}

async function texts(session: { events: AsyncIterable<FlowEvent>; result: Promise<unknown> }): Promise<string[]> {
  const seen: string[] = [];
  for await (const event of session.events) if (event.kind === 'agent_text') seen.push(event.text);
  await session.result;
  return seen;
}

test('a dry-run agent answers the developer, then finishes its task', async () => {
  const hub = new Interventions();
  const provider = withInterventions(new DryRunProvider({}, 50), hub);
  const developer = (async () => {
    while (!hub.running.includes('coder')) await tick(1);
    hub.send('а почему так?');
    while (!hub.waiting.length) await tick(5);
    hub.send(''); // Enter: back to the task
  })();

  const session = provider.start(run('coder'));
  const seen = await texts(session);
  await developer;

  expect(seen.some((t) => t.includes('отвечает разработчику: а почему так?'))).toBe(true);
  expect(seen.filter((t) => t === '[dry-run] coder working…').length).toBeGreaterThanOrEqual(1);
  expect((await session.result).text).toBe('[dry-run] report from coder');
  expect(await session.sessionId).toBe('dry-coder');
  expect(hub.running).toEqual([]);
});

test('an instruction reaches a dry-run agent and it goes on to its answer', async () => {
  const hub = new Interventions();
  const provider = withInterventions(new DryRunProvider({}, 50), hub);
  const session = provider.start(run('code'));
  while (!hub.running.includes('code')) await tick(1);
  hub.instruct('code', 'Keep the old endpoint.');

  const seen = await texts(session);

  expect(seen).toContain('[dry-run] code учитывает указание: Keep the old endpoint.');
  expect((await session.result).text).toBe('[dry-run] report from code');
});

test("an interrupted turn that doesn't wind down is dropped", async () => {
  const hub = new Interventions();
  const inbox: Inbox = hub.open('x');
  inbox.put('стоп');
  const stuck = new Promise<string>(() => undefined);

  expect(await watch(stuck, inbox, async () => undefined, 0.05)).toEqual({
    kind: 'interrupted',
    result: null,
    message: message('стоп'),
  });
});

test('watch stops waiting even if the interrupt itself never returns', async () => {
  const inbox = new Interventions().open('x');
  inbox.put('stop');
  const stuck = new Promise<never>(() => undefined);
  const watched = await watch(stuck, inbox, () => stuck, 0.02);
  expect(watched).toEqual({ kind: 'interrupted', result: null, message: message('stop') });
}, 1000);

test('a dropped turn is aborted and cannot publish events or a session id to the next turn', async () => {
  const hub = new Interventions();
  const first = new EventQueue<AgentEvent>();
  const late = Promise.withResolvers<string>();
  const signals: AbortSignal[] = [];
  const provider = withInterventions(
    {
      start(turn) {
        signals.push(turn.signal);
        if (signals.length === 1) {
          const stuck = new Promise<never>(() => undefined);
          return { events: first, sessionId: late.promise, result: stuck, interrupt: () => stuck };
        }
        late.resolve('old');
        first.push(new AgentText('code', 'old'));
        first.close();
        return new DryRunProvider().start(turn);
      },
    },
    hub,
    0.02,
  );
  const session = provider.start(run('code'));
  hub.instruct('code', 'continue');
  expect(await texts(session)).not.toContain('old');
  expect(await session.sessionId).toBe('dry-code');
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
}, 1000);

test('a failed session save aborts the provider and takes precedence over a retryable failure or a result', async () => {
  for (const fail of [false, true]) {
    const lost = new Error('run lease lost');
    const attempts: AbortSignal[] = [];
    const runner = new ProviderRunner(
      () => ({
        start(turn) {
          attempts.push(turn.signal);
          const session = new DryRunProvider().start(turn);
          if (!fail) return session;
          const error = new ProviderFailure(
            turn,
            new Error('spawn failed'),
            'start',
            performance.now(),
            { spawnError: 'EAGAIN' },
            (text) => text,
          );
          return { ...session, result: Promise.reject(error) };
        },
      }),
      () => undefined,
    );
    const call = { ...run('code'), node: 'code', continuePrompt: null };
    const result = runner.run(call, () => {
      throw lost;
    });
    await expect(result).rejects.toBe(lost);
    expect(attempts.map((signal) => signal.aborted)).toEqual([true]);
    expect(call.signal.aborted).toBe(false);
  }
});

test('a missing session id does not hold a result and a late id is ignored', async () => {
  const late = Promise.withResolvers<string>();
  const saved: string[] = [];
  const runner = new ProviderRunner(
    () => ({ start: (turn) => ({ ...new DryRunProvider().start(turn), sessionId: late.promise }) }),
    () => undefined,
  );
  const call = { ...run('code'), node: 'code', continuePrompt: null };
  const result = await runner.run(call, (id) => saved.push(id));
  expect(result.sessionId).toBe('anthropic:dry-code');
  late.resolve('old');
  await tick();
  expect(saved).toEqual([]);
}, 1000);

test('a pause stops the turn and holds the agent until it goes on: a talk meanwhile, an instruction kept for then', async () => {
  const hub = new Interventions();
  const inbox = hub.open('coder');
  const turns: Turn[] = [];
  const done = converse('do it', inbox, async (turn): Promise<Watched<string>> => {
    turns.push(turn);
    // the task's turn: until the pause
    if (turns.length === 1) return { kind: 'interrupted', result: 'stopped', message: await inbox.take() };
    return { kind: 'finished', result: `turn ${turns.length}` };
  });
  expect(hub.pauseAll()).toEqual(['coder']);
  await tick();
  expect([inbox.state, hub.waiting]).toEqual(['paused', []]); // held: not waiting for a reply
  expect(hub.instruct('coder', 'use retries')).toBe(true); // kept for when it goes on
  hub.send('почему так?', ['coder']); // a talk while held
  await tick();
  expect(hub.waiting).toEqual(['coder']); // it answered: the developer's turn
  hub.continueAll();

  const results = await done;
  expect(turns).toEqual([
    { kind: 'task', prompt: 'do it' },
    { kind: 'dialog', message: 'почему так?' },
    { kind: 'instruction', message: 'use retries' }, // the task goes on with the instruction
  ]);
  expect([results.at(-1), inbox.state]).toEqual(['turn 3', 'working']);
});

test('the pause over before the agent took it: dropped; an agent not held takes `continue` as nothing', async () => {
  const hub = new Interventions();
  const inbox = hub.open('coder');
  hub.pauseAll();
  hub.continueAll();
  expect(inbox.pending).toBe(0);
  hub.continueAll(); // nobody held: a `continue` it ignores
  expect(
    await watch(
      tick(20).then(() => 'done'),
      inbox,
      async () => undefined,
    ),
  ).toEqual({ kind: 'finished', result: 'done' });
});

test('Ctrl-C while an agent waits for the developer ends its call at once', async () => {
  const hub = new Interventions();
  const stop = new AbortController();
  const session = withInterventions(new DryRunProvider({}, 50), hub).start(run('coder', { signal: stop.signal }));
  void texts(session).catch(() => undefined);
  while (!hub.running.includes('coder')) await tick(1);
  hub.send('а почему так?');
  while (!hub.waiting.length) await tick(5);
  stop.abort(new Error('Ctrl-C'));
  await expect(session.result).rejects.toThrow('Ctrl-C');
  expect(hub.running).toEqual([]);
});

test('the current agent: the one waiting for a reply, else the one that said something last, else the last started', async () => {
  const agent = (label: string, waiting: boolean, spoke: number) => ({ label, waiting, spoke });
  expect(currentAgent([])).toBeNull();
  expect(currentAgent([agent('a', false, 0), agent('b', false, 0)])).toBe('b');
  expect(currentAgent([agent('a', false, 2), agent('b', false, 1), agent('c', false, 0)])).toBe('a');
  expect(currentAgent([agent('a', false, 3), agent('b', true, 1), agent('c', true, 2)])).toBe('c');

  const hub = new Interventions();
  const a = hub.open('a');
  const b = hub.open('b');
  hub.open('c');
  expect(hub.recipients()).toEqual(['c', 'a', 'b']); // the last started first, the rest as they started
  hub.spoke(b);
  hub.spoke(a);
  expect(hub.recipients()).toEqual(['a', 'b', 'c']);
  const reply = b.reply();
  await tick();
  expect(hub.recipients()).toEqual(['b', 'a', 'c']);
  hub.send('');
  await reply;
});

test("an agent's text or tool call makes it the one that spoke last", async () => {
  const hub = new Interventions();
  const turns = new Map<string, EventQueue<AgentEvent>>();
  const silent = (r: AgentRun) => {
    const events = new EventQueue<AgentEvent>();
    turns.set(r.label, events);
    return {
      events,
      sessionId: Promise.resolve(r.label),
      result: new Promise<never>(() => undefined),
      interrupt: async () => undefined,
    };
  };
  const provider = withInterventions({ start: silent }, hub);
  provider.start(run('a'));
  provider.start(run('b'));
  expect(hub.recipients()).toEqual(['b', 'a']);
  turns.get('a')?.push(new AgentText('a', 'hi'));
  await tick();
  expect(hub.recipients()).toEqual(['a', 'b']);
});

const VIEW = { workspace: null, params: {}, journal: 'Request: x\n\n## Log\n\n(nothing yet)' };

function supervisorSetup(answer: unknown, delay = 0, prompt: string | null = 's.md') {
  const dir = tempDir('musher-sv-');
  writeFileSync(
    join(dir, 's.md'),
    "{{ message }} · node {{ node }} · working: {{ running | join(', ') if running | length else 'none' }}",
  );
  writeFileSync(join(dir, 'supervisor.md'), '---\ntools: Read\n---\nYou supervise.');
  const hub = new Interventions();
  const events: FlowEvent[] = [];
  const provider = new DryRunProvider({ agents: { supervisor: answer } }, delay);
  const prompts: string[] = [];
  const resumes: (string | null)[] = [];
  const inner = new ProviderRunner(
    () => provider,
    (e) => events.push(e),
  );
  const supervisor = new Supervisor({
    spec: supervisorSpec({ path: join(dir, 'supervisor.md'), provider: 'anthropic', model: 'm' }),
    prompt,
    hub,
    runner: {
      run: (call, onSession) => (prompts.push(call.prompt), resumes.push(call.resume), inner.run(call, onSession)),
    },
    templates: new Templates(dir),
    view: () => Promise.resolve({ vars: VIEW, cwd: dir }),
    node: () => 'code',
    sink: (e) => events.push(e),
  });
  return { hub, events, supervisor, prompts, resumes };
}

test('the supervisor answers, keeps a remark, instructs the agents working now — and gets no inbox itself', async () => {
  const routing = {
    reply: 'передал',
    remark: 'Keep the old endpoint.',
    instructions: [
      { agent: 'code', text: 'Keep it.' },
      { agent: 'gone', text: 'x' },
    ],
  };
  const { hub, events, supervisor, prompts } = supervisorSetup(routing);
  const code = hub.open('code');
  const running: string[][] = [];
  const watcher = setInterval(() => running.push(hub.running), 0);

  const result = await supervisor.handle('не трогай старый эндпоинт');
  clearInterval(watcher);

  expect(result?.reply).toBe('передал');
  expect(prompts[0]).toBe('не трогай старый эндпоинт · node code · working: code');
  const remarks: string[] = [];
  hub.onRemark((text) => remarks.push(text));
  expect(remarks).toEqual(['Keep the old endpoint.']);
  expect(await code.take()).toEqual(message('Keep it.', 'instruction'));
  const lines = events.filter((e): e is Info => e instanceof Info).map((e) => [e.text, e.warning]);
  expect(lines).toEqual([
    ['передал', false],
    ['замечание на весь прогон: Keep the old endpoint.', false],
    ['→ code: Keep it.', false],
    ['gone уже не работает — указание не доставлено', true],
  ]);
  expect(running.every((names) => !names.includes('supervisor'))).toBe(true);
});

test("messages are handled one at a time, in the supervisor's own session", async () => {
  const { supervisor, prompts, resumes } = supervisorSetup({ reply: 'ok', remark: null, instructions: [] }, 20);
  await Promise.all([supervisor.handle('one'), supervisor.handle('two')]);
  expect(prompts.map((p) => p.split(' · ')[0])).toEqual(['one', 'two']);
  expect(resumes).toEqual([null, 'anthropic:dry-supervisor']); // it remembers the talk
});

test("the built-in prompt: musher's own variables only — the message, the step, the journal, the workspace", async () => {
  const { supervisor, prompts } = supervisorSetup({ reply: 'ok', remark: null, instructions: [] }, 0, null);
  await supervisor.handle('что сейчас?');
  expect(prompts[0]).toContain('## Message\n\nчто сейчас?');
  expect(prompts[0]).toContain('Step at work: code. Agents working now: none.');
  expect(prompts[0]).toContain(VIEW.journal);
  expect(prompts[0]).not.toContain('Worktree:'); // no workspace yet
  expect(SUPERVISOR_PROMPT).toContain('{{ journal }}');
});

test('activity lines are what the supervisor reads of the run', () => {
  expect(activity(new Info('verify', 'ok'))).toBe('verify: ok');
  const finished = {
    kind: 'node_finished',
    node: 'test',
    seconds: 1,
    outcome: 'fix',
    goto: 'fix',
    limits: [],
    stages: [],
  } as const;
  expect(activity({ ...finished, skipped: false })).toBe('[node test finished: fix → fix]');
  expect(activity({ ...finished, outcome: '', skipped: true })).toBe('[node test passed by → fix]');
});
