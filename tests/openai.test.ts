/** The Codex provider against a scripted `codex app-server` (`codex_fake.ts`), and once against a real process. */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { z } from 'zod';
import type { AgentSpec } from '../src/config/agents.ts';
import {
  AgentFinished,
  AgentModel,
  AgentStarted,
  AgentText,
  AgentThinking,
  AgentToolCall,
  AgentToolFailed,
  type AgentEvent,
} from '../src/core/events.ts';
import { strictProblems } from '../src/flow/schema.ts';
import type { AgentRun, AgentSession, Launch } from '../src/provider/base.ts';
import { providerFailureInfo, type ProviderFailureInfo } from '../src/provider/failure.ts';
import { CONTINUE, Interventions, withInterventions } from '../src/provider/interventions.ts';
import type { ServerNotification } from '../src/provider/openai/codex_protocol/ServerNotification.ts';
import {
  codexCommand,
  EventTranslator,
  homeProblem,
  OpenAIProvider,
  outputSchema,
  type OpenAIOptions,
} from '../src/provider/openai/index.ts';
import { CODEX_PROTOCOL_VERSION } from '../src/provider/openai/protocol_version.ts';
import { ProviderRunner } from '../src/provider/runner.ts';
import { strictSchema, zodAnswer } from '../src/provider/schema.ts';
import {
  command,
  completed,
  delta,
  FakeCodex,
  HANG,
  HOLD,
  message,
  started,
  turnDone,
  type Step,
} from './codex_fake.ts';
import { tempDir } from './toy.ts';

const Finding = z.object({
  location: z.string().describe('file:line'),
  severity: z.enum(['high', 'medium', 'low']),
  note: z.string(),
});
const QualityReview = z.object({ satisfied: z.boolean(), findings: z.array(Finding) });

function home(): string {
  const dir = tempDir('musher-codex-home-');
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'test-key' }));
  return dir;
}

function options(over: Partial<OpenAIOptions> = {}): OpenAIOptions {
  return { command: null, home: home(), config: {}, ...over };
}

function spec(over: Partial<AgentSpec> = {}): AgentSpec {
  return {
    name: 'quality-reviewer',
    description: '',
    prompt: 'Review once.',
    provider: 'openai',
    model: 'gpt-6.1-sol',
    tools: ['Read', 'Bash'],
    effort: 'medium',
    timeout: null,
    sandbox: 'read',
    ...over,
  };
}

const launch: Launch = {
  name: 'musher-test',
  argv: (cmd) => ['sbx', 'exec', '-i', 'musher-test', ...cmd],
  env: { SECRET: 's' },
};

function agentRun(over: Partial<AgentRun> = {}): AgentRun {
  return {
    spec: spec(),
    prompt: 'Check the diff.',
    cwd: '/work/repo',
    label: 'quality-reviewer',
    resume: null,
    node: 'quality_review',
    output: zodAnswer(QualityReview),
    signal: new AbortController().signal,
    instructions: 'You are the `quality-reviewer` agent…\n\n# Your role: quality-reviewer\n\nReview once.',
    launch,
    ...over,
  };
}

/** The session's events (as they stream) and its result. */
async function finish(session: AgentSession) {
  const events: AgentEvent[] = [];
  const pump = (async () => {
    for await (const e of session.events) events.push(e);
  })();
  try {
    return { result: await session.result, events };
  } finally {
    await pump;
  }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !check(); i++) await tick(1);
  if (!check()) throw new Error('never happened');
}

const answer = { satisfied: false, findings: [{ location: 'a.go:3', severity: 'high', note: 'nil map' }] };

test("a new thread runs in the container with Codex's own sandbox off", async () => {
  const codex = new FakeCodex([[completed(message(JSON.stringify(answer))), turnDone()]]);
  const provider = new OpenAIProvider(
    options({ config: { model_reasoning_summary: 'concise', tools: { web_search: true } } }),
    { spawn: codex.spawn },
  );

  const { result, events } = await finish(provider.start(agentRun()));

  const [process] = codex.processes;
  expect(process?.argv.slice(0, 5)).toEqual(['sbx', 'exec', '-i', 'musher-test', 'codex']);
  expect(process?.argv.slice(4)).toEqual([
    'codex',
    '--config',
    'model_reasoning_summary="concise"',
    '--config',
    'tools.web_search=true',
    'app-server',
    '--listen',
    'stdio://',
  ]);
  expect(process?.env.SECRET).toBe('s');
  expect(process?.env.PATH).toBe(globalThis.process.env.PATH); // the sbx client's own environment, plus the secrets
  expect(codex.calls.map(([method]) => method)).toEqual(['initialize', 'initialized', 'thread/start', 'turn/start']);
  expect(codex.params('initialize')).toEqual({
    clientInfo: { name: 'musher', title: 'musher', version: '0.1.0' },
    capabilities: { experimentalApi: false, requestAttestation: false },
  });
  expect(codex.params('thread/start')).toEqual({
    cwd: '/work/repo',
    model: 'gpt-6.1-sol',
    sandbox: 'danger-full-access',
    approvalPolicy: 'never',
    config: { features: { codex_hooks: false }, project_doc_max_bytes: 0 },
    developerInstructions: agentRun().instructions,
  });
  expect(codex.params('turn/start')).toEqual({
    threadId: 'th-1',
    input: [{ type: 'text', text: 'Check the diff.', text_elements: [] }],
    effort: 'medium',
    outputSchema: outputSchema(strictSchema(QualityReview)),
  });
  expect(result).toEqual({
    text: JSON.stringify(answer),
    sessionId: 'th-1',
    costUsd: null,
    turns: 1,
    structured: answer,
  });
  expect(events[0]).toEqual(new AgentStarted('quality-reviewer'));
  expect(events[1]).toEqual(new AgentModel('quality-reviewer', 'gpt-6.1-sol-2026-09', 'medium')); // what the runtime runs
  expect(events.at(-1)).toBeInstanceOf(AgentFinished);
  expect(process?.signals).toEqual([]); // stdin EOF ends a completed call without cancelling its transport
});

test("the developer's images go into the turn as localImage inputs after its text; files only by their path in it", async () => {
  const codex = new FakeCodex([[completed(message(JSON.stringify(answer))), turnDone()]]);
  const provider = new OpenAIProvider(options(), { spawn: codex.spawn });
  const attached = (id: string, kind: 'image' | 'file', path: string) => ({
    id,
    run: 'r1',
    kind,
    name: path,
    mime: '',
    path,
    size: 1,
    width: null,
    height: null,
    created: '',
  });
  const attachments = [
    attached('att-1', 'image', '/s/a.png'),
    attached('att-2', 'file', '/s/b.log'),
    attached('att-3', 'image', '/s/c.jpg'),
  ];

  await finish(provider.start(agentRun({ prompt: 'see [image #1: a.png]', attachments })));

  expect(codex.params('turn/start')).toMatchObject({
    input: [
      { type: 'text', text: 'see [image #1: a.png]', text_elements: [] },
      { type: 'localImage', path: '/s/a.png' },
      { type: 'localImage', path: '/s/c.jpg' },
    ],
  });
});

test("a resumed thread is not sent the instructions again; its config is musher's own (no agent options any more)", async () => {
  const codex = new FakeCodex([[completed(message('done')), turnDone()]]);
  const provider = new OpenAIProvider(options(), { spawn: codex.spawn });
  const run = agentRun({ resume: 'th-7', output: null, spec: spec({ effort: 'max' }) });

  const { result } = await finish(provider.start(run));

  expect(codex.calls.map(([method]) => method)).toEqual(['initialize', 'initialized', 'thread/resume', 'turn/start']);
  const resume = codex.params('thread/resume');
  expect(resume).toMatchObject({ threadId: 'th-7', sandbox: 'danger-full-access', approvalPolicy: 'never' });
  expect('developerInstructions' in resume).toBe(false);
  expect(resume.config).toEqual({ features: { codex_hooks: false }, project_doc_max_bytes: 0 });
  const turn = codex.params('turn/start');
  expect(['outputSchema' in turn, turn.effort, turn.threadId]).toEqual([false, 'xhigh', 'th-7']); // max: Codex's xhigh
  expect([result.text, result.sessionId, result.structured]).toEqual(['done', 'th-7', null]);
});

test('the session id is known as soon as the thread starts, and interrupt() stops the turn', async () => {
  const codex = new FakeCodex([[completed(message('looking', 'm0', 'commentary')), HOLD]]);
  const session = new OpenAIProvider(options(), { spawn: codex.spawn }).start(agentRun());
  const done = finish(session);

  expect(await session.sessionId).toBe('th-1'); // before the turn ends: a crash mid-node continues this thread
  await until(() => codex.calls.some(([m]) => m === 'turn/start'));
  await session.interrupt();
  expect(codex.params('turn/interrupt')).toEqual({ threadId: 'th-1', turnId: 'u1' });

  const { result, events } = await done;
  expect([result.text, result.structured, result.sessionId]).toEqual(['looking', null, 'th-1']); // what it said so far
  expect(events.at(-1)).toBeInstanceOf(AgentFinished);
  await session.interrupt(); // over: nothing to stop
});

test("a turn that doesn't stop after turn/interrupt fails the call by the drain time", async () => {
  const codex = new FakeCodex([[HANG]]);
  const session = new OpenAIProvider(options(), { spawn: codex.spawn, drain: 0.05 }).start(agentRun());
  const done = finish(session);
  await until(() => codex.calls.some(([m]) => m === 'turn/start'));
  await session.interrupt(); // returns: it doesn't hang on a runtime that ignores the request
  await expect(done).rejects.toThrow("the turn didn't stop within 0.05s of turn/interrupt");
  expect(codex.processes[0]?.signals).toContain('SIGTERM');
});

for (const noReply of ['initialize', 'thread/start', 'turn/start', 'turn/interrupt'] as const) {
  test(`interrupt has one deadline even without a response to ${noReply}`, async () => {
    const codex = new FakeCodex([[HANG]], [], { noReply });
    const session = new OpenAIProvider(options(), { spawn: codex.spawn, drain: 0.05 }).start(agentRun());
    const waiting = noReply === 'turn/interrupt' ? 'turn/start' : noReply;
    await until(() => codex.calls.some(([method]) => method === waiting));

    await Promise.all([session.interrupt(), session.interrupt()]);
    await expect(session.result).rejects.toThrow("the turn didn't stop within 0.05s of turn/interrupt");
    expect(codex.processes[0]?.signals).toContain('SIGTERM');
    const interrupts = codex.calls.filter(([method]) => method === 'turn/interrupt');
    expect(interrupts).toHaveLength(noReply === 'turn/interrupt' ? 1 : 0);
    if (waiting !== 'turn/start') await expect(session.sessionId).rejects.toThrow('never started');
  }, 1500);
}

test('turn/completed ends an interruption even if the interrupt RPC never replies', async () => {
  const codex = new FakeCodex([[completed(message('partial')), HOLD]], [], { noReply: 'turn/interrupt' });
  const session = new OpenAIProvider(options(), { spawn: codex.spawn }).start(agentRun());
  await session.sessionId;
  await session.interrupt();
  expect(await session.result).toMatchObject({ text: 'partial', sessionId: 'th-1' });
  expect(codex.processes[0]?.signals).toEqual([]);
}, 1500);

test('an exited app-server releases interrupt even before the thread is known', async () => {
  const codex = new FakeCodex([[HANG]], [], { noReply: 'thread/start' });
  const session = new OpenAIProvider(options(), { spawn: codex.spawn }).start(agentRun());
  await until(() => codex.calls.some(([method]) => method === 'thread/start'));
  const stopped = session.interrupt();
  codex.processes[0]?.end('exit code 101');
  await stopped;
  await expect(session.result).rejects.toThrow('codex app-server exited (exit code 101)');
}, 1500);

test('the agent timeout covers an unresponsive handshake', async () => {
  const codex = new FakeCodex([[HANG]], [], { noReply: 'initialize' });
  const session = new OpenAIProvider(options(), { spawn: codex.spawn }).start(
    agentRun({ spec: spec({ timeout: 0.05 }) }),
  );
  await expect(session.result).rejects.toThrow('timed out after 0.05s');
  expect(codex.processes[0]?.signals).toContain('SIGTERM');
}, 1500);

test('a notification not shaped as the protocol says is shown, and the turn goes on', async () => {
  const codex = new FakeCodex([
    [{ method: 'item/completed', params: { turnId: 'u1', item: null } }, completed(message('{}')), turnDone()],
  ]);
  const { result, events } = await finish(
    new OpenAIProvider(options(), { spawn: codex.spawn }).start(agentRun({ output: null })),
  );
  expect(result.text).toBe('{}');
  expect(events.find((e) => e instanceof AgentToolFailed)).toMatchObject({ tool: 'item/completed', denied: false });
});

test('the developer stops a Codex agent, talks to it and sends it back (withInterventions)', async () => {
  const final = { satisfied: true, findings: [] };
  const codex = new FakeCodex([
    [completed(message('looking', 'm0', null)), HOLD],
    [completed(message('the nil map is fine: it is never written', 'm1', null)), turnDone()],
    [completed(message(JSON.stringify(final))), turnDone()],
  ]);
  const hub = new Interventions();
  const provider = withInterventions(new OpenAIProvider(options(), { spawn: codex.spawn }), hub, 5);

  const developer = (async () => {
    await until(() => codex.calls.some(([m]) => m === 'turn/start'));
    expect(hub.send('@quality-reviewer а nil map там точно проблема?')).toEqual({
      to: ['quality-reviewer'],
      text: 'а nil map там точно проблема?',
    });
    await until(() => hub.waiting.length > 0);
    hub.send('');
  })();
  const { result, events } = await finish(provider.start(agentRun()));
  await developer;

  expect(codex.calls.filter(([m]) => m === 'turn/interrupt')).toHaveLength(1);
  const turns = codex.calls.filter(([m]) => m === 'turn/start').map(([, p]) => p);
  const prompt = (p: Record<string, unknown> | undefined) => (p?.input as { text: string }[] | undefined)?.[0]?.text;
  expect(prompt(turns[1])).toContain('nil map там точно проблема?');
  expect('outputSchema' in (turns[1] ?? {})).toBe(false); // the dialog: free text
  expect([prompt(turns[2]), turns[2]?.outputSchema]).toEqual([CONTINUE, outputSchema(strictSchema(QualityReview))]);
  expect(codex.calls.filter(([m]) => m === 'thread/resume').map(([, p]) => p.threadId)).toEqual(['th-1', 'th-1']); // one thread
  expect(events.filter((e) => e instanceof AgentText).map((e) => e.text)).toContain(
    'the nil map is fine: it is never written',
  );
  expect([result.structured, result.sessionId]).toEqual([final, 'th-1']);
});

test("a failed turn, an error that won't be retried and a broken answer fail the call", async () => {
  const fail = async (steps: Step[]) => {
    const codex = new FakeCodex([steps]);
    return finish(new OpenAIProvider(options(), { spawn: codex.spawn }).start(agentRun())).then(
      () => '',
      (e: unknown) => String(e),
    );
  };
  expect(await fail([turnDone('failed', 'unknown model gpt-x')])).toBe(
    'AgentRunError: quality-reviewer: unknown model gpt-x',
  );
  const error = {
    method: 'error',
    params: { threadId: 'th-1', turnId: 'u1', willRetry: false, error: { message: 'quota exceeded' } },
  };
  expect(await fail([error, turnDone('failed')])).toContain('quota exceeded');
  expect(await fail([completed(message('not json')), turnDone()])).toContain('no valid structured output');
  expect(await fail([turnDone('interrupted')])).toContain('the turn was interrupted'); // not by musher
});

test('a turn over its time limit is stopped and the process goes', async () => {
  const codex = new FakeCodex([[HANG]]);
  const session = new OpenAIProvider(options(), { spawn: codex.spawn }).start(
    agentRun({ spec: spec({ timeout: 0.05 }) }),
  );
  await expect(finish(session)).rejects.toThrow('quality-reviewer: timed out after 0.05s');
  expect(codex.processes[0]?.signals).toContain('SIGTERM');
});

test("the run's signal aborts the call", async () => {
  const codex = new FakeCodex([[HANG]]);
  const abort = new AbortController();
  const session = new OpenAIProvider(options(), { spawn: codex.spawn }).start(agentRun({ signal: abort.signal }));
  const done = finish(session);
  await until(() => codex.calls.some(([m]) => m === 'turn/start'));
  abort.abort();
  await expect(done).rejects.toThrow('quality-reviewer: aborted');
  expect(codex.processes[0]?.signals).toContain('SIGTERM');

  const before = new FakeCodex([[HANG]]); // aborted before it began: nothing starts
  const stopped = new AbortController();
  stopped.abort();
  await expect(
    finish(new OpenAIProvider(options(), { spawn: before.spawn }).start(agentRun({ signal: stopped.signal }))),
  ).rejects.toThrow('aborted');
  expect(before.processes).toEqual([]);
});

test('the runtime asking for an approval is declined, and the turn goes on', async () => {
  const codex = new FakeCodex([
    [
      { ask: 'item/commandExecution/requestApproval', params: { threadId: 'th-1', turnId: 'u1', itemId: 'c1' } },
      completed(message('{}')),
      turnDone(),
    ],
  ]);
  await finish(new OpenAIProvider(options(), { spawn: codex.spawn }).start(agentRun({ output: null })));
  expect(codex.processes[0]?.answers.get(1000)).toEqual({ id: 1000, result: { decision: 'decline' } });
});

test('a runtime that dies fails the call with what it said', async () => {
  const codex = new FakeCodex([
    [completed(message('working', 'm0', null)), { die: 'panic: lost the model', code: 101 }],
  ]);
  await expect(finish(new OpenAIProvider(options(), { spawn: codex.spawn }).start(agentRun()))).rejects.toThrow(
    'quality-reviewer: codex app-server exited (exit code 101): panic: lost the model',
  );
});

test('a run outside a container is refused, and so is a CODEX_HOME without a login', async () => {
  const codex = new FakeCodex([]);
  const session = new OpenAIProvider(options(), { spawn: codex.spawn }).start(agentRun({ launch: null }));
  await expect(finish(session)).rejects.toThrow('quality-reviewer: no container');
  await expect(session.sessionId).rejects.toThrow('never started');
  expect(codex.processes).toEqual([]);

  const elsewhere = join(tempDir('musher-codex-'), 'elsewhere');
  expect(() => new OpenAIProvider(options({ home: elsewhere }))).toThrow(
    `mkdir -p ${elsewhere} && CODEX_HOME=${elsewhere} codex login`,
  );
  expect(homeProblem(elsewhere)).toContain('no Codex login for musher');
});

test('a real process: the launch argv runs, its environment and exit reach the provider', async () => {
  const fixture = join(import.meta.dirname, 'fixtures', 'fake_codex.mjs');
  const real: Launch = {
    name: 'musher-real',
    argv: (cmd) => [process.execPath, fixture, ...cmd],
    env: { FAKE_SECRET: 's3' },
  };
  const provider = new OpenAIProvider(options({ command: '/opt/codex' }));

  const { result, events } = await finish(
    provider.start(agentRun({ launch: real, output: null, spec: spec({ effort: null }) })),
  );
  expect(JSON.parse(result.text)).toEqual({ argv: ['/opt/codex', 'app-server', '--listen', 'stdio://'], secret: 's3' });
  expect(result.sessionId).toBe('th-real');
  expect(events[1]).toEqual(new AgentModel('quality-reviewer', 'gpt-real', 'low')); // no effort of its own: the thread's

  const dying: Launch = { ...real, env: { FAKE_CODEX: 'die' } };
  const failed = finish(provider.start(agentRun({ launch: dying })));
  await expect(failed).rejects.toThrow('quality-reviewer: codex app-server exited (exit code 1): Error: not logged in');
  const details = await failed.then(() => undefined, providerFailureInfo);
  expect(details).toMatchObject({ provider: 'openai', phase: 'initialize', exit_code: 1, signal: null, attempt: 1 });
});

test('one retry for a transient failure creating the process, with a redacted diagnostic', async () => {
  const codex = new FakeCodex([[completed(message('done')), turnDone()]]);
  const attempts: number[] = [];
  const retries: ProviderFailureInfo[] = [];
  const provider = new OpenAIProvider(options(), {
    spawn: (argv, env) => {
      if (attempts.length === 1) throw Object.assign(new Error('spawn hidden'), { code: 'EAGAIN' });
      return codex.spawn(argv, env);
    },
    redact: (text) => text.replace('hidden', '***'),
  });
  const runner = new ProviderRunner(
    () => ({
      start: (run) => {
        attempts.push(run.attempt ?? 0);
        return provider.start({ ...run, launch });
      },
    }),
    () => undefined,
  );
  const call = {
    ...agentRun(),
    node: 'quality_review',
    continuePrompt: null,
    output: null,
    onRetry: (details: ProviderFailureInfo) => retries.push(details),
  };
  const reply = await runner.run(call, () => undefined);
  expect(reply.text).toBe('done');
  expect(attempts).toEqual([1, 2]);
  expect(retries).toHaveLength(1);
  expect(retries[0]).toMatchObject({ phase: 'spawn', attempt: 1, reason: 'spawn ***', provider: 'openai' });
});

test('a second failed spawn is final and a missing executable is never retried', async () => {
  for (const [code, count] of [
    ['EMFILE', 2],
    ['ENOENT', 1],
  ] as const) {
    let calls = 0;
    const provider = new OpenAIProvider(options(), {
      spawn: () => {
        calls++;
        throw Object.assign(new Error('spawn failed'), { code });
      },
    });
    const runner = new ProviderRunner(
      () => ({ start: (run) => provider.start({ ...run, launch }) }),
      () => undefined,
    );
    const failed = runner.run({ ...agentRun(), node: 'n', continuePrompt: null }, () => undefined);
    await expect(failed).rejects.toThrow('spawn failed');
    expect((await failed.then(() => undefined, providerFailureInfo))?.attempt).toBe(count);
    expect(calls).toBe(count);
  }
});

test('the image version is checked during initialize and a mismatch only logs a warning', async () => {
  for (const prefix of ['codex', 'musher']) {
    for (const version of [CODEX_PROTOCOL_VERSION, '9.8.7']) {
      const log = join(tempDir(), 'agents.log');
      const userAgent = `${prefix}/${version}` + (prefix === 'musher' ? ' (Linux; arm64) terminal' : '');
      const codex = new FakeCodex([[completed(message('{}')), turnDone()]], [], { userAgent });
      const provider = new OpenAIProvider(options(), { spawn: codex.spawn, logPath: log });
      expect((await provider.start(agentRun()).result).text).toBe('{}');
      const rows = readFileSync(log, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line.slice(line.lastIndexOf('\t') + 1)) as Record<string, unknown>);
      const warnings = rows.filter((row) => row.code === 'codex_protocol_version_mismatch');
      if (version === CODEX_PROTOCOL_VERSION) expect(warnings).toHaveLength(0);
      else {
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatchObject({
          level: 'warning',
          phase: 'initialize',
          expected: CODEX_PROTOCOL_VERSION,
          actual: version,
        });
      }
    }
  }
});

test('successful calls carry a stable invocation id and run identity through shutdown and finish', async () => {
  const log = join(tempDir(), 'agents.log');
  const codex = new FakeCodex([[completed(message('{}')), turnDone()]]);
  const provider = new OpenAIProvider(options(), { spawn: codex.spawn, logPath: log, runId: 'run-logging' });
  await finish(provider.start(agentRun()));
  const rows = readFileSync(log, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line.slice(line.lastIndexOf('\t') + 1)) as Record<string, unknown>);
  expect(new Set(rows.map((row) => row.invocation_id)).size).toBe(1);
  expect(rows.every((row) => row.run_id === 'run-logging' && row.node === 'quality_review')).toBe(true);
  expect(rows.find((row) => row.phase === 'shutdown')?.shutdown).toBe('eof');
  expect(rows.at(-1)).toMatchObject({ phase: 'finish', outcome: 'completed' });
  expect(codex.processes[0]?.signals).toEqual([]);
});

test('an unresponsive transport cannot hold a completed session or mask the original turn failure', async () => {
  for (const fail of [false, true]) {
    const log = join(tempDir(), 'agents.log');
    const codex = new FakeCodex([
      [completed(message('{}')), turnDone(fail ? 'failed' : 'completed', fail ? 'quota exhausted' : null)],
    ]);
    const provider = new OpenAIProvider(options(), {
      logPath: log,
      shutdownGrace: 5,
      spawn: (argv, env) => ({
        ...codex.spawn(argv, env),
        exited: new Promise<string>(() => undefined),
        kill: () => undefined,
      }),
    });
    const result = finish(provider.start(agentRun()));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('session result hung on transport shutdown')), 500);
    });
    try {
      const bounded = Promise.race([result, late]);
      if (fail) {
        // Let Bun run the fake transport's setImmediate callbacks before inspecting the rejection.
        const outcome = await bounded.catch((error: unknown) => error);
        expect(outcome).toMatchObject({ name: 'AgentRunError', message: 'quality-reviewer: quota exhausted' });
      } else expect((await bounded).result.structured).toEqual({});
    } finally {
      clearTimeout(timer);
    }
    expect(readFileSync(log, 'utf8')).toContain('"shutdown":"unresponsive"');
    expect(readFileSync(log, 'utf8')).toContain(`"outcome":"${fail ? 'failed' : 'completed'}"`);
  }
});

test("the codex command line: musher's own executable and config", () => {
  expect(codexCommand({ command: null, home: '/h', config: {} })).toEqual([
    'codex',
    'app-server',
    '--listen',
    'stdio://',
  ]);
  expect(codexCommand({ command: 'codex', home: '/h', config: { a: { b: [1, 2] }, s: 'x' } })).toEqual([
    'codex',
    '--config',
    'a.b=[1,2]',
    '--config',
    's="x"',
    'app-server',
    '--listen',
    'stdio://',
  ]);
});

// --- notifications → events ---------------------------------------------------------------------------------------

function notification(step: Step): ServerNotification {
  return step as unknown as ServerNotification;
}

test('scenario presentation waits for the completed phase and successful turn before showing the final', () => {
  const seen: AgentEvent[] = [];
  const events = new EventTranslator('rev', (e) => seen.push(e), null, true);
  events.handle(notification(completed(message('{"example":"JSON commentary"}', 'comment', 'commentary'))));
  expect(seen).toEqual([new AgentText('rev', '{"example":"JSON commentary"}')]);
  events.handle(notification(started(message('', 'final', null))));
  events.handle(notification(delta('final', '{"satisfied": true,\n')));
  events.handle(notification(delta('final', '"findings": []}')));
  expect(seen).toHaveLength(1);
  const raw = '{"satisfied": true,\n"findings": []}';
  events.handle(notification(completed(message(raw, 'final', 'final_answer'))));
  expect(seen).toHaveLength(1);
  events.finish(true);
  expect(seen).toEqual([new AgentText('rev', '{"example":"JSON commentary"}'), new AgentText('rev', raw, 'scenario')]);
  expect(events.finalResponse).toBe(raw);
});

test('scenario presentation keeps failed/interrupted final candidates and partial messages visible', () => {
  for (const status of ['failed', 'interrupted'] as const) {
    const seen: AgentEvent[] = [];
    const events = new EventTranslator('rev', (e) => seen.push(e), null, true);
    events.handle(notification(completed(message('Cannot finish the check'))));
    events.handle(notification(started(message('', 'partial', null))));
    events.handle(notification(delta('partial', 'diagnostic detail')));
    events.handle(notification(turnDone(status)));
    events.finish(false);
    expect(seen).toEqual([new AgentText('rev', 'Cannot finish the check'), new AgentText('rev', 'diagnostic detail')]);
  }
});

test('scenario presentation handles a runtime without phases and leaves dialog turns visible', async () => {
  const raw = JSON.stringify({ satisfied: true, findings: [] });
  const codex = new FakeCodex([
    [
      completed(message('Checking callers', 'comment', null)),
      started(command('inProgress')),
      completed(message(raw, 'final', null)),
      turnDone(),
    ],
    [completed(message('Here is the explanation')), turnDone()],
  ]);
  const provider = new OpenAIProvider(options(), { spawn: codex.spawn });
  const task = await finish(provider.start(agentRun({ scenarioPresentation: true })));
  expect(task.result.structured).toEqual({ satisfied: true, findings: [] });
  expect(task.events.filter((e) => e.kind === 'agent_text')).toEqual([
    new AgentText('quality-reviewer', 'Checking callers'),
    new AgentText('quality-reviewer', raw, 'scenario'),
  ]);
  const dialog = await finish(
    provider.start(agentRun({ scenarioPresentation: true, output: null, turn: { kind: 'dialog', message: 'why?' } })),
  );
  expect(dialog.events.filter((e) => e.kind === 'agent_text')).toEqual([
    new AgentText('quality-reviewer', 'Here is the explanation'),
  ]);
});

test('notifications become agent events', () => {
  const seen: AgentEvent[] = [];
  const events = new EventTranslator('rev', (e) => seen.push(e));
  const steps: Step[] = [
    completed({ type: 'reasoning', id: 'r1', summary: ['looking at Load'], content: [] }),
    started(command('inProgress')),
    completed(command('failed', 'fatal:   bad rev')),
    completed({
      type: 'fileChange',
      id: 'f1',
      status: 'completed',
      changes: [{ path: 'a.go', kind: { type: 'update' }, diff: '' }],
    }),
    completed({
      type: 'fileChange',
      id: 'f2',
      status: 'declined',
      changes: [{ path: '/home/x', kind: { type: 'add' }, diff: '' }],
    }),
    started({
      type: 'mcpToolCall',
      id: 't1',
      server: 'tracker',
      environmentId: null,
      tool: 'get_issue',
      status: 'inProgress',
      arguments: {},
    }),
    completed({ type: 'webSearch', id: 'w1', query: 'zod  v4 toJSONSchema', action: null, results: null }),
    completed(message('thinking out loud', 'm0', 'commentary')),
    completed(message('{"satisfied": true, "findings": []}')),
    turnDone(),
  ];
  for (const step of steps) events.handle(notification(step));

  expect(seen).toEqual([
    new AgentThinking('rev', 'looking at Load'),
    new AgentToolCall('rev', 'Bash', 'git diff'),
    new AgentToolFailed('rev', 'Bash', 'fatal: bad rev', false),
    new AgentToolCall('rev', 'Edit', 'a.go'),
    new AgentToolCall('rev', 'Edit', '/home/x'),
    new AgentToolFailed('rev', 'Edit', 'declined', true),
    new AgentToolCall('rev', 'tracker.get_issue', ''),
    new AgentToolCall('rev', 'WebSearch', 'zod v4 toJSONSchema'),
    new AgentText('rev', 'thinking out loud'),
    new AgentText('rev', '{"satisfied": true, "findings": []}'),
  ]);
  expect(events.finalResponse).toBe('{"satisfied": true, "findings": []}'); // the final answer, not the commentary
  expect(events.error).toBeNull();

  events.handle(
    notification({
      method: 'error',
      params: { threadId: 'th-1', turnId: 'u1', willRetry: true, error: { message: 'retrying' } },
    }),
  );
  expect(events.error).toBeNull();
  events.handle(
    notification({
      method: 'error',
      params: { threadId: 'th-1', turnId: 'u1', willRetry: false, error: { message: 'boom' } },
    }),
  );
  expect(events.error).toBe('boom');
});

test('streamed text comes line by line and is not repeated', () => {
  const seen: AgentEvent[] = [];
  const events = new EventTranslator('rev', (e) => seen.push(e));
  events.handle(notification(started(message('', 'm1', null))));
  events.handle(notification(started({ type: 'reasoning', id: 'r1', summary: [], content: [] })));
  for (const piece of ['first li', 'ne\nsecond', ' line']) events.handle(notification(delta('m1', piece)));
  events.handle(notification(delta('r1', 'hmm\n', 'item/reasoning/summaryTextDelta')));
  events.handle(notification(completed({ type: 'reasoning', id: 'r1', summary: ['hmm'], content: [] })));
  events.handle(notification(completed(message('first line\nsecond line', 'm1', null))));

  expect(seen).toEqual([
    new AgentText('rev', 'first line'),
    new AgentThinking('rev', 'hmm'),
    new AgentText('rev', 'second line'),
  ]);
  expect(events.finalResponse).toBe('first line\nsecond line'); // no final_answer phase: the last message
});

// --- the answer's schema --------------------------------------------------------------------------------------------

test("musher's own schema (from zod) is strict: closed objects, all required, nullable as anyOf for Codex", () => {
  const Answer = z.object({
    review: QualityReview,
    note: z.string().nullable().describe('why'),
    extra: z.string().optional(),
    count: z.number().int().default(3),
    result: z.discriminatedUnion('status', [
      z.object({ status: z.literal('ok') }),
      z.object({ status: z.literal('bad'), why: z.string() }),
    ]),
    nested: z.object({ x: z.string() }).nullable(),
  });
  const schema = outputSchema(strictSchema(Answer));

  expect(strictProblems(schema)).toEqual([]);
  expect(schema.required).toEqual(['review', 'note', 'extra', 'count', 'result', 'nested']);
  expect(schema.additionalProperties).toBe(false);
  const props = schema.properties as Record<string, Record<string, unknown>>;
  expect(props.note).toEqual({ description: 'why', anyOf: [{ type: 'string' }, { type: 'null' }] });
  expect(props.count).toEqual({ type: 'integer' }); // no default, no zod int bounds
  expect(props.result?.anyOf).toHaveLength(2);
  expect(props.nested?.anyOf).toEqual([
    { type: 'object', properties: { x: { type: 'string' } }, required: ['x'], additionalProperties: false },
    { type: 'null' },
  ]);
  const review = props.review as { properties: { findings: { items: Record<string, unknown> } } };
  expect(review.properties.findings.items).toMatchObject({
    additionalProperties: false,
    required: ['location', 'severity', 'note'],
  });
  expect(strictProblems({ type: 'object', properties: { a: { type: 'string', default: 'x' } } })).toEqual([
    '$: additionalProperties must be false',
    '$.a: not required',
    '$.a: unsupported keyword default',
  ]);
});

test("a scenario's schema goes to Codex as sent, but its nullable spelling: type [T, null] as anyOf", () => {
  const schema = {
    type: 'object',
    properties: {
      note: { type: ['string', 'null'], description: 'why' },
      type: { type: 'string' }, // a field called "type"
    },
    required: ['note', 'type'],
    additionalProperties: false,
  };
  expect(strictProblems(schema)).toEqual([]);
  expect(outputSchema(schema)).toEqual({
    ...schema,
    properties: {
      note: { description: 'why', anyOf: [{ type: 'string' }, { type: 'null' }] },
      type: { type: 'string' },
    },
  });
});

const skillPlugin = '/run/skills/projection';
const skillFile = join(skillPlugin, 'skills', 'ast-index', 'SKILL.md');

test.each(['ast-index', 'musher-shared:ast-index'])(
  'verifies shared skill %s before starting or resuming the thread',
  async (name) => {
    const codex = new FakeCodex(
      [[completed(message(JSON.stringify(answer))), turnDone()]],
      [{ name, path: skillFile, enabled: true }],
    );
    const provider = new OpenAIProvider(options(), { spawn: codex.spawn });
    for (const resume of [null, 'th-1']) {
      await finish(provider.start(agentRun({ resume, skillPlugin, spec: spec({ skills: ['ast-index'] }) })));
      expect(codex.processes.at(-1)?.requests.map((request) => request.method)).toEqual([
        'initialize',
        'initialized',
        'skills/extraRoots/set',
        'skills/list',
        resume ? 'thread/resume' : 'thread/start',
        'turn/start',
      ]);
    }
    expect(codex.params('skills/extraRoots/set')).toEqual({ extraRoots: [skillPlugin + '/skills'] });
    expect(codex.params('skills/list')).toEqual({ cwds: ['/work/repo'], forceReload: true });
  },
);

test.each([
  { reason: 'missing skill', skills: [] },
  { reason: 'foreign namespace', skills: [{ name: 'other:ast-index', path: skillFile, enabled: true }] },
  {
    reason: 'wrong file',
    skills: [{ name: 'musher-shared:ast-index', path: '/other/skills/ast-index/SKILL.md', enabled: true }],
  },
  { reason: 'disabled skill', skills: [{ name: 'musher-shared:ast-index', path: skillFile, enabled: false }] },
])('rejects a $reason before starting a thread', async ({ skills }) => {
  const codex = new FakeCodex([[completed(message(JSON.stringify(answer))), turnDone()]], skills);
  const provider = new OpenAIProvider(options(), { spawn: codex.spawn });
  const run = agentRun({ skillPlugin, spec: spec({ skills: ['ast-index'] }) });
  await expect(finish(provider.start(run))).rejects.toThrow(`did not discover shared skill ast-index at ${skillFile}`);
  expect(codex.processes.at(-1)?.requests.at(-1)?.method).toBe('skills/list');
});
