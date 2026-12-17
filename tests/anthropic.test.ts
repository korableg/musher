import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { AgentSpec } from '../src/config/agents.ts';
import {
  AgentModel,
  AgentText,
  AgentThinking,
  AgentToolCall,
  AgentToolFailed,
  type AgentEvent,
} from '../src/core/events.ts';
import { textOf } from '../src/core/json.ts';
import { AnthropicProvider, type ClaudeQuery, type QueryFn } from '../src/provider/anthropic/index.ts';
import { AgentRunError, type AgentRun, type AgentSession, type Launch } from '../src/provider/base.ts';
import { providerFailureInfo } from '../src/provider/failure.ts';
import { CONTINUE, Interventions, withInterventions } from '../src/provider/interventions.ts';
import { ProviderRunner } from '../src/provider/runner.ts';
import { strictSchema, zodAnswer } from '../src/provider/schema.ts';
import { png, tempDir } from './toy.ts';

const VerifyResult = z.object({ passed: z.boolean(), report: z.string() });

/** In a scripted turn: the CLI keeps working until interrupted, closed, aborted or `go()`. */
const HOLD = Symbol('hold');
type Step = SDKMessage | typeof HOLD;

class FakeQuery implements ClaudeQuery {
  readonly prompts: string[] = [];
  readonly contents: SDKUserMessage['message']['content'][] = []; // the user messages as sent
  interrupted = false;
  closed = false;
  inputEnded = false;
  private wake: () => void = () => undefined;
  private held = new Promise<void>((resolve) => (this.wake = resolve));

  constructor(
    readonly options: Options,
    private readonly prompt: AsyncIterable<SDKUserMessage>,
    private readonly script: Step[],
  ) {
    options.abortController?.signal.addEventListener('abort', () => this.wake());
  }

  getContextUsage: ClaudeQuery['getContextUsage'] = async () => ({});

  go(): void {
    this.wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
    const input = this.prompt[Symbol.asyncIterator]();
    const first = await input.next();
    if (!first.done) this.prompts.push(textOf(first.value.message.content));
    if (!first.done) this.contents.push(first.value.message.content);
    void input.next().then(() => (this.inputEnded = true)); // the provider ends its input when the turn is over
    for (const step of this.script) {
      if (step === HOLD) {
        await this.held;
        if (this.options.abortController?.signal.aborted) throw new Error('Claude Code process aborted by user');
        continue;
      }
      if (this.closed) return;
      yield step;
    }
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    this.wake();
  }

  close(): void {
    this.closed = true;
    this.wake();
  }
}

/** Every `query()` (one CLI process) plays the next scripted turn. */
function fakeClaude(...turns: Step[][]): { query: QueryFn; opened: FakeQuery[] } {
  const opened: FakeQuery[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    const fake = new FakeQuery(options, prompt, turns.shift() ?? []);
    opened.push(fake);
    return fake;
  };
  return { query, opened };
}

function sdk(message: Record<string, unknown>): SDKMessage {
  return { uuid: 'u', session_id: 's1', parent_tool_use_id: null, ...message } as unknown as SDKMessage;
}
const init = (session = 's1') => sdk({ type: 'system', subtype: 'init', session_id: session });
const assistant = (model: string, ...content: Record<string, unknown>[]) =>
  sdk({ type: 'assistant', message: { model, content } });
const text = (value: string) => ({ type: 'text', text: value });
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: 'tool_use', id, name, input });
const toolError = (id: string, content: string) =>
  sdk({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content }] },
  });
const streamed = (event: Record<string, unknown>) => sdk({ type: 'stream_event', event });
function result(changes: Record<string, unknown> = {}): SDKMessage {
  return sdk({
    type: 'result',
    subtype: 'success',
    result: '',
    is_error: false,
    num_turns: 1,
    total_cost_usd: 0,
    errors: [],
    ...changes,
  });
}

function spec(changes: Partial<AgentSpec> = {}): AgentSpec {
  return {
    name: 'verifier',
    description: '',
    prompt: 'Verify.',
    provider: 'anthropic',
    model: 'opus',
    tools: ['Read', 'Bash'],
    effort: null,
    timeout: null,
    sandbox: 'read',
    ...changes,
  };
}

const launch: Launch = {
  name: 'c1',
  argv: (command) => ['sbx', 'exec', '-i', 'c1', ...command],
  env: { SECRET: 's' },
};

function agentRun(changes: Partial<AgentRun> = {}): AgentRun {
  return {
    spec: spec(),
    prompt: 'verify it',
    cwd: tempDir('musher-claude-'),
    label: 'verifier',
    resume: null,
    node: 'verify',
    output: zodAnswer(VerifyResult),
    signal: new AbortController().signal,
    instructions: 'You are the `verifier` agent.',
    launch,
    ...changes,
  };
}

async function collect(session: AgentSession): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of session.events) events.push(event);
  return events;
}

const answer = { passed: true, report: 'done' };

test('scenario presentation separates streamed commentary from the structured final without guessing JSON', async () => {
  const stream = (value: string): SDKMessage[] => [
    streamed({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }),
    streamed({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } }),
    streamed({ type: 'content_block_stop', index: 0 }),
    assistant('claude-opus-5-5', text(value)),
  ];
  const raw = JSON.stringify(answer);
  const { query } = fakeClaude([
    init(),
    ...stream('Checking callers\n'),
    assistant('claude-opus-5-5', toolUse('read-1', 'Read', { file_path: 'service.go' })),
    ...stream(raw),
    assistant('claude-opus-5-5', toolUse('output-1', 'StructuredOutput', answer)),
    sdk({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'output-1', content: 'ok' }] } }),
    result({ structured_output: answer }),
  ]);
  const session = new AnthropicProvider({ plugins: [] }, { query }).start(agentRun({ scenarioPresentation: true }));
  const events = collect(session);
  expect((await session.result).structured).toEqual(answer);
  const seen = await events;
  expect(seen.filter((e) => e.kind === 'agent_text')).toEqual([
    new AgentText('verifier', 'Checking callers'),
    new AgentText('verifier', raw, 'scenario'),
  ]);
  expect(seen.filter((e) => e.kind === 'agent_tool_call')).toEqual([
    new AgentToolCall('verifier', 'Read', 'service.go'),
  ]);
});

test('scenario presentation keeps dialog text and text from failed task turns visible', async () => {
  const { query } = fakeClaude(
    [init(), assistant('claude-opus-5-5', text('Here is the explanation')), result()],
    [
      init(),
      assistant('claude-opus-5-5', text('Cannot read the repository')),
      result({
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['permission denied'],
      }),
    ],
  );
  const provider = new AnthropicProvider({ plugins: [] }, { query });
  const dialog = provider.start(
    agentRun({ scenarioPresentation: true, output: null, turn: { kind: 'dialog', message: 'why?' } }),
  );
  const dialogEvents = collect(dialog);
  await dialog.result;
  expect((await dialogEvents).filter((e) => e.kind === 'agent_text')).toEqual([
    new AgentText('verifier', 'Here is the explanation'),
  ]);
  const failed = provider.start(agentRun({ scenarioPresentation: true }));
  const failedEvents = collect(failed);
  await expect(failed.result).rejects.toThrow('permission denied');
  expect((await failedEvents).filter((e) => e.kind === 'agent_text')).toEqual([
    new AgentText('verifier', 'Cannot read the repository'),
  ]);
});

test('a fresh run: the CLI in the container, its structured answer, cost and turns', async () => {
  const { query, opened } = fakeClaude([
    init(),
    assistant('claude-opus-5-5', text('checking')),
    result({ structured_output: answer, total_cost_usd: 1.5, num_turns: 3 }),
  ]);
  const session = new AnthropicProvider({ plugins: [] }, { query }).start(agentRun());
  const events = collect(session);

  const done = await session.result;

  expect(done).toEqual({ text: 'checking', sessionId: 's1', costUsd: 1.5, turns: 3, structured: answer });
  expect(await session.sessionId).toBe('s1');
  const kinds = (await events).map((e) => e.kind);
  expect(kinds[0]).toBe('agent_started');
  expect(kinds.at(-1)).toBe('agent_finished');
  expect((await events).at(-1)).toMatchObject({ turns: 3, cost_usd: 1.5, is_error: false });
  const [fake] = opened;
  expect(fake?.prompts).toEqual(['verify it']);
  expect(fake?.inputEnded).toBe(true); // stdin closed after the result: the CLI exits
  expect(fake?.closed).toBe(true);
});

test('the session id is known before the result', async () => {
  const { query, opened } = fakeClaude([init('s9'), HOLD, result({ session_id: 's9', structured_output: answer })]);
  const session = new AnthropicProvider({ plugins: [] }, { query }).start(agentRun());
  let settled = false;
  void session.result.then(() => (settled = true));

  expect(await session.sessionId).toBe('s9');
  expect(settled).toBe(false);
  opened[0]?.go();
  expect((await session.result).sessionId).toBe('s9');
});

test("the options: nothing of the user's, the container's sandbox, the tools whitelist, the strict schema", () => {
  const dir = tempDir('musher-plugins-');
  const registry = join(dir, 'installed_plugins.json');
  writeFileSync(
    registry,
    JSON.stringify({ version: 2, plugins: { 'skills@market': [{ installPath: '/p/skills/1.0' }] } }),
  );
  const provider = new AnthropicProvider({ plugins: ['skills@market', '/my/plugin'] }, { installedPlugins: registry });
  const abort = new AbortController();

  const reader = provider.options(agentRun({ spec: spec({ effort: 'minimal' }), resume: 's0' }), launch, abort);
  const writer = provider.options(
    agentRun({ spec: spec({ tools: ['Read', 'Edit'], effort: 'max', sandbox: 'write' }), output: null }),
    launch,
    abort,
  );

  expect(provider.pluginDirs).toEqual(['/p/skills/1.0', '/my/plugin']);
  expect(reader).toMatchObject({
    pathToClaudeCodeExecutable: 'claude',
    model: 'opus',
    effort: 'low',
    resume: 's0',
    settingSources: [],
    settings: { sandbox: { enabled: false }, autoMemoryEnabled: false, autoDreamEnabled: false },
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    strictMcpConfig: true,
    tools: ['Read', 'Bash'],
    allowedTools: ['Read', 'Bash'],
    plugins: [
      { type: 'local', path: '/p/skills/1.0' },
      { type: 'local', path: '/my/plugin' },
    ],
    systemPrompt: { type: 'preset', preset: 'claude_code', append: 'You are the `verifier` agent.' },
    includePartialMessages: true,
    abortController: abort,
  });
  expect(reader.disallowedTools).toContain('Edit');
  expect(reader.disallowedTools).not.toContain('Bash');
  expect(reader.env).toMatchObject({ SECRET: 's', PATH: process.env.PATH }); // the sbx client's, plus its secrets by name
  expect(reader.outputFormat).toEqual({ type: 'json_schema', schema: strictSchema(VerifyResult) });
  expect([reader.maxTurns, reader.extraArgs]).toEqual([undefined, undefined]); // no limits of the yaml's any more
  expect(reader.outputFormat?.schema).toMatchObject({ additionalProperties: false, required: ['passed', 'report'] });
  expect(writer).toMatchObject({ effort: 'max', tools: ['Read', 'Edit'] });
  expect(writer.outputFormat).toBeUndefined(); // text
  expect(writer.resume).toBeUndefined();
  expect(writer.disallowedTools).toContain('Bash');
});

test("the CLI process is the launch's argv; its stderr goes to the log", async () => {
  const log = join(tempDir('musher-log-'), 'agents.log');
  const script =
    "process.stderr.write('a warning\\n'); process.stdout.write(JSON.stringify({args:process.argv.slice(1),secret:process.env.MUSHER_TEST_TOKEN}))";
  const node: Launch = {
    name: 'c1',
    argv: (command) => [process.execPath, '-e', script, ...command],
    env: { MUSHER_TEST_TOKEN: 'forwarded-test-value' },
  };
  const options = new AnthropicProvider({ plugins: [] }, { logPath: log }).options(
    agentRun({ launch: node }),
    node,
    new AbortController(),
  );

  const child = options.spawnClaudeCodeProcess?.({
    command: 'claude',
    args: ['--output-format', 'stream-json'],
    env: { PATH: process.env.PATH },
    signal: new AbortController().signal,
  });
  const out: Buffer[] = [];
  child?.stdout.on('data', (chunk: Buffer) => out.push(chunk));
  await new Promise((resolve) => child?.once('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 50)); // the stderr reader's last line

  expect(JSON.parse(Buffer.concat(out).toString())).toEqual({
    args: ['claude', '--output-format', 'stream-json'],
    secret: 'forwarded-test-value',
  });
  const logged = readFileSync(log, 'utf8').trimEnd();
  expect(logged).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \[verifier\] a warning\t/);
  expect(JSON.parse(logged.slice(logged.lastIndexOf('\t') + 1))).toMatchObject({
    source: 'anthropic',
    run_id: null,
    invocation_id: expect.any(String),
  });
});

test('an interrupted SDK response after dispatch is never retried, even when it mentions a spawn error', async () => {
  let calls = 0;
  const provider = new AnthropicProvider(
    { plugins: [] },
    {
      query: ({ prompt, options }) => {
        calls++;
        const query = new FakeQuery(options, prompt, []);
        query[Symbol.asyncIterator] = async function* () {
          yield init();
          throw Object.assign(new Error('Query closed before response received'), { code: 'EAGAIN' });
        };
        return query;
      },
    },
  );
  const runner = new ProviderRunner(
    () => ({ start: (run) => provider.start({ ...run, launch }) }),
    () => undefined,
  );
  const failed = runner.run({ ...agentRun(), node: 'n', continuePrompt: null }, () => undefined);
  await expect(failed).rejects.toThrow('Query closed before response received');
  const details = await failed.then(() => undefined, providerFailureInfo);
  expect(details).toMatchObject({ attempt: 1, phase: 'work', provider: 'anthropic', signal: null });
  expect(calls).toBe(1);
});

test('a run outside a container is refused', async () => {
  const { query, opened } = fakeClaude();
  const session = new AnthropicProvider({ plugins: [] }, { query }).start(agentRun({ launch: null }));

  await expect(session.result).rejects.toThrow(AgentRunError);
  await expect(session.result).rejects.toThrow(/no container/);
  await expect(session.sessionId).rejects.toThrow();
  expect(await collect(session)).toEqual([]);
  expect(opened).toEqual([]);
});

test('events: streamed lines, tool calls, refused tools, the model the API answered with', async () => {
  const { query } = fakeClaude([
    init(),
    streamed({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
    streamed({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan\nit' } }),
    streamed({ type: 'content_block_stop', index: 0 }),
    assistant('claude-opus-5-5', { type: 'thinking', thinking: 'plan\nit' }), // streamed already: not again
    assistant('claude-opus-5-5', text('not streamed'), toolUse('t1', 'Bash', { command: 'go   test ./...' })),
    toolError('t1', 'Permission to use Bash has been denied'),
    assistant('<synthetic>', text('x')),
    assistant('claude-sonnet-5-5', toolUse('t2', 'StructuredOutput', { passed: true })),
    toolError('t2', 'bad answer'),
    result({ structured_output: answer }),
  ]);
  const session = new AnthropicProvider({ plugins: [] }, { query }).start(
    agentRun({ spec: spec({ effort: 'minimal' }) }),
  );
  const events = collect(session);
  await session.result;

  expect((await events).filter((e) => e.kind !== 'agent_started' && e.kind !== 'agent_finished')).toEqual([
    new AgentThinking('verifier', 'plan'),
    new AgentThinking('verifier', 'it'),
    new AgentModel('verifier', 'claude-opus-5-5', 'low'),
    new AgentText('verifier', 'not streamed'),
    new AgentToolCall('verifier', 'Bash', 'go test ./...'),
    new AgentToolFailed('verifier', 'Bash', 'Permission to use Bash has been denied', true),
    new AgentText('verifier', 'x'),
    new AgentModel('verifier', 'claude-sonnet-5-5', 'low'), // the fallback; <synthetic> is the CLI's own
  ]);
});

test('an error result fails the call; so does a missing structured answer', async () => {
  const failing = fakeClaude([
    init(),
    result({ subtype: 'error_max_turns', is_error: true, errors: ['too many turns'] }),
  ]);
  const failed = new AnthropicProvider({ plugins: [] }, { query: failing.query }).start(agentRun());
  await expect(failed.result).rejects.toThrow('verifier: error_max_turns: too many turns');

  const silent = fakeClaude([init(), result({ result: 'done' })]);
  await expect(
    new AnthropicProvider({ plugins: [] }, { query: silent.query }).start(agentRun()).result,
  ).rejects.toThrow(/no structured output/);

  const plain = fakeClaude([init(), result({ result: 'the report' })]);
  const reply = await new AnthropicProvider({ plugins: [] }, { query: plain.query }).start(agentRun({ output: null }))
    .result;
  expect(reply).toMatchObject({ text: 'the report', structured: null });
});

test('a turn that runs over its timeout is stopped', async () => {
  const { query, opened } = fakeClaude([init(), HOLD, result({ structured_output: answer })]);
  const session = new AnthropicProvider({ plugins: [] }, { query }).start(agentRun({ spec: spec({ timeout: 0.05 }) }));

  await expect(session.result).rejects.toThrow('verifier: timed out after 0.05s');
  expect(opened[0]?.options.abortController?.signal.aborted).toBe(true);
  expect(opened[0]?.closed).toBe(true);
});

test("the run's signal stops the process", async () => {
  const stop = new AbortController();
  const { query, opened } = fakeClaude([init(), HOLD, result({ structured_output: answer })]);
  const session = new AnthropicProvider({ plugins: [] }, { query }).start(agentRun({ signal: stop.signal }));
  await session.sessionId;

  stop.abort(new Error('Ctrl-C'));

  await expect(session.result).rejects.toThrow('Ctrl-C');
  expect(opened[0]?.options.abortController?.signal.aborted).toBe(true);
});

test('an interrupted turn ends with what it did so far', async () => {
  const { query, opened } = fakeClaude([
    init(),
    assistant('claude-opus-5-5', text('working')),
    HOLD,
    result({ subtype: 'error_during_execution', is_error: true, total_cost_usd: 0.4 }),
  ]);
  const session = new AnthropicProvider({ plugins: [] }, { query }).start(agentRun());
  const events = collect(session);
  await session.sessionId;

  await session.interrupt();
  const done = await session.result;

  expect(opened[0]?.interrupted).toBe(true);
  expect(done).toMatchObject({ text: 'working', sessionId: 's1', costUsd: 0.4, structured: null });
  expect((await events).at(-1)).toMatchObject({ kind: 'agent_finished', is_error: false });
});

test("a CLI that doesn't wind down after an interrupt is killed after the drain", async () => {
  const { query, opened } = fakeClaude([init(), HOLD, result({ structured_output: answer })]);
  const session = new AnthropicProvider({ plugins: [] }, { query, drain: 0.05 }).start(agentRun());
  await session.sessionId;
  const fake = opened[0];
  if (fake === undefined) throw new Error('no process');
  fake.interrupt = () => new Promise(() => undefined); // never answers the control request

  await session.interrupt();

  expect(fake.options.abortController?.signal.aborted).toBe(true);
  await expect(session.result).rejects.toThrow(AgentRunError);
});

test('an acknowledged SDK interruption that never ends the turn is still bounded', async () => {
  const { query, opened } = fakeClaude([init(), HOLD]);
  const session = new AnthropicProvider({ plugins: [] }, { query, drain: 0.05 }).start(agentRun());
  await session.sessionId;
  const fake = opened[0];
  if (!fake) throw new Error('no process');
  let requests = 0;
  fake.interrupt = async () => {
    requests++;
  };
  await Promise.all([session.interrupt(), session.interrupt()]);
  await expect(session.result).rejects.toThrow("the turn didn't stop within 0.05s");
  expect(requests).toBe(1);
  expect(fake.closed).toBe(true);
  expect(fake.options.abortController?.signal.aborted).toBe(true);
}, 1500);

test('the developer stops a Claude agent, talks to it and sends it back: each turn its own CLI process', async () => {
  const { query, opened } = fakeClaude(
    [
      init(),
      assistant('claude-opus-5-5', text('working')),
      HOLD,
      result({ subtype: 'error_during_execution', is_error: true, total_cost_usd: 1 }),
    ],
    [
      init(),
      assistant('claude-opus-5-5', text('ok, will do it with an error')),
      result({ result: 'ok', total_cost_usd: 0.5 }),
    ],
    [init(), result({ structured_output: answer, total_cost_usd: 2 })],
  );
  const hub = new Interventions();
  const session = withInterventions(new AnthropicProvider({ plugins: [] }, { query }), hub).start(agentRun());
  const events = collect(session);

  await session.sessionId;
  expect(hub.send('стоп, верни ошибку вместо паники').to).toEqual(['verifier']);
  while (hub.waiting.length === 0) await new Promise((resolve) => setTimeout(resolve, 1)); // the agent answered
  expect(hub.send('').to).toEqual(['verifier']); // back to the task
  const done = await session.result;

  const [work, dialog, back] = opened;
  expect(work?.interrupted).toBe(true);
  expect(work?.options.outputFormat).toBeDefined();
  expect(dialog?.prompts[0]).toContain('стоп, верни ошибку вместо паники');
  expect(dialog?.options.outputFormat).toBeUndefined(); // free text: the schema is the process's
  expect([dialog?.options.resume, back?.options.resume]).toEqual(['s1', 's1']); // one session across the processes
  expect(back?.prompts).toEqual([CONTINUE]);
  expect(back?.options.outputFormat).toBeDefined();
  expect(done.structured).toEqual(answer);
  expect(await events).toContainEqual(new AgentText('verifier', 'ok, will do it with an error')); // the reply in the log
});

test("the developer's images go into the user message as image blocks after the text; a file, or an image gone, doesn't", async () => {
  const dir = tempDir('musher-claude-att-');
  writeFileSync(join(dir, 'shot.png'), png(2, 3));
  const attached = (id: string, kind: 'image' | 'file', name: string, mime: string) =>
    ({ id, run: 'r1', kind, name, mime, path: join(dir, name), size: 33, width: 2, height: 3, created: '' }) as const;
  const { query, opened } = fakeClaude(
    [init(), result({ structured_output: answer })],
    [init(), result({ structured_output: answer })],
  );
  const provider = new AnthropicProvider({ plugins: [] }, { query });
  const image = attached('att-1', 'image', 'shot.png', 'image/png');
  const log = attached('att-2', 'file', 'build.log', 'text/plain');
  const gone = attached('att-3', 'image', 'gone.png', 'image/png');

  await provider.start(agentRun({ prompt: 'see [image #1: shot.png]', attachments: [image, log, gone] })).result;
  await provider.start(agentRun({ prompt: 'plain', attachments: [log] })).result;

  expect(opened[0]?.contents[0]).toEqual([
    { type: 'text', text: 'see [image #1: shot.png]' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png(2, 3).toString('base64') } },
  ]);
  expect(opened[1]?.contents[0]).toBe('plain'); // no images: the text as ever
});

/** A discriminated union, as answer schemas carry their outcomes. */
const RESULT = z.discriminatedUnion('status', [
  z.object({ status: z.literal('passed') }),
  z.object({ status: z.literal('failed'), report: z.string() }),
]);

test('the strict form keeps nullable fields nullable and unions as anyOf', () => {
  const strict = strictSchema(
    z.object({ a: z.string().nullable().default(null), default: z.number().int(), u: RESULT }),
  );
  expect(strict).toMatchObject({
    required: ['a', 'default', 'u'],
    additionalProperties: false,
    properties: { default: { type: 'integer' } },
  });
  expect(JSON.stringify(strict)).not.toContain('9007199254740991'); // zod's safe-integer bounds dropped
  expect(strict).toHaveProperty('properties.a', { type: ['string', 'null'] });
  expect(strict.properties).toHaveProperty('u.anyOf');
});

test('loads the shared skill plugin alongside the installed Go plugin and checks Claude’s native inventory', async () => {
  const skillPlugin = '/run/skills/projection';
  const plugins = [{ name: 'musher-shared', path: skillPlugin }];
  const loaded = (skills: string[]) => sdk({ type: 'system', subtype: 'init', plugins, skills });
  const fake = fakeClaude(
    [loaded(['musher-shared:ast-index', 'cc-skills-golang:go']), result()],
    [loaded(['cc-skills-golang:go']), result()],
  );
  const registry = join(tempDir(), 'installed_plugins.json');
  writeFileSync(registry, JSON.stringify({ plugins: { 'cc-skills-golang@samber': [{ installPath: '/plugins/go' }] } }));
  const provider = new AnthropicProvider(
    { plugins: ['cc-skills-golang@samber'] },
    {
      installedPlugins: registry,
      query: fake.query,
    },
  );
  const run = agentRun({ skillPlugin, spec: spec({ skills: ['ast-index'] }), output: null });
  await provider.start(run).result;
  const options = fake.opened[0]?.options;
  expect(options?.plugins).toEqual([
    { type: 'local', path: '/plugins/go' },
    { type: 'local', path: skillPlugin },
  ]);
  expect(options?.tools).toContain('Skill');
  expect(options?.allowedTools).toContain('Skill');
  expect(options?.skills).toBeUndefined();
  await expect(provider.start({ ...run, resume: 's1' }).result).rejects.toThrow('did not discover shared skill');
});

test('checks omitted shared skills against the model’s local inventory in the loaded plugin', async () => {
  const plugin = '/run/skills/projection';
  const installed = { name: 'musher-shared', path: plugin };
  const ast = {
    name: 'musher-shared:ast-index',
    source: 'plugin',
    path: join(plugin, 'skills', 'ast-index', 'SKILL.md'),
    tokens: 1,
  };
  const run = agentRun({ skillPlugin: plugin, spec: spec({ skills: ['ast-index'] }), output: null });

  const start = (plugins: (typeof installed)[], entries: (Omit<typeof ast, 'path'> & { path?: string })[]) => {
    const calls: { detail: 'summary' }[] = [];
    const query: QueryFn = ({ options, prompt }) => {
      const session = new FakeQuery(options, prompt, [
        sdk({ type: 'system', subtype: 'init', plugins, skills: [] }),
        result(),
      ]);
      session.getContextUsage = async (options) => {
        calls.push(options);
        return {
          skills: {
            totalSkills: entries.length,
            includedSkills: entries.length,
            tokens: entries.length,
            skillFrontmatter: entries,
          },
        };
      };
      return session;
    };
    return { done: new AnthropicProvider({ plugins: [] }, { query }).start(run).result, calls };
  };

  const found = start([installed], [ast]);
  await found.done;
  expect(found.calls).toEqual([{ detail: 'summary' }]);
  for (const entries of [
    [],
    [{ ...ast, source: 'project' }],
    [{ ...ast, name: 'other:ast-index' }],
    [{ ...ast, path: '/other/skills/ast-index/SKILL.md' }],
    [{ name: ast.name, source: ast.source, tokens: ast.tokens }],
  ]) {
    await expect(start([installed], entries).done).rejects.toThrow('did not discover shared skill ast-index');
  }
  for (const plugins of [[], [{ ...installed, path: '/other' }], [{ ...installed, name: 'other' }]]) {
    const missing = start(plugins, [ast]);
    await expect(missing.done).rejects.toThrow('did not load the shared skill plugin');
    expect(missing.calls).toEqual([]);
  }
});
