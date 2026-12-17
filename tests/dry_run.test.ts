import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { z } from 'zod';
import type { AgentSpec } from '../src/config/agents.ts';
import type { AgentEvent } from '../src/core/events.ts';
import { answerSchema } from '../src/flow/schema.ts';
import type { AgentRun } from '../src/provider/base.ts';
import { DryRunProvider } from '../src/provider/dry_run.ts';
import { fake } from '../src/provider/fake.ts';
import { zodAnswer } from '../src/provider/schema.ts';
import { tempDir } from './toy.ts';

const Verification = zodAnswer(
  z.object({
    result: z.discriminatedUnion('status', [
      z.object({ status: z.literal('passed') }),
      z.object({ status: z.literal('broken'), report: z.string() }),
      z.object({ status: z.literal('outside_diff'), report: z.string() }),
    ]),
  }),
);
const Status = zodAnswer(
  z.discriminatedUnion('status', [
    z.object({ status: z.literal('satisfied') }),
    z.object({ status: z.literal('findings'), findings: z.array(z.string()) }),
  ]),
);
const Plan = zodAnswer(
  z.object({
    plan: z.string(),
    steps: z.array(z.object({ id: z.string(), depends_on: z.array(z.string()) })),
    ticket: z.object({ summary: z.string(), kind: z.enum(['Task', 'Bug']) }).nullable(),
    count: z.number().int(),
    ok: z.boolean(),
    note: z.string().default('none'),
  }),
);

test("a fake answer fits any schema: musher's own (from zod), a scenario's (JSON Schema)", () => {
  expect(fake(Plan)).toEqual({
    plan: '[dry-run] plan',
    steps: [],
    ticket: null,
    count: 0,
    ok: true,
    note: '[dry-run] note',
  });
  expect(fake(Verification)).toEqual({ result: { status: 'passed' } });
  const text = answerSchema({
    type: 'object',
    properties: { text: { type: 'string' }, n: { type: ['number', 'null'] } },
    required: ['text', 'n'],
    additionalProperties: false,
  });
  expect(fake(text)).toEqual({ text: '[dry-run] text', n: null });
  expect(fake(text, { text: 'hi' })).toEqual({ text: 'hi', n: null });
  expect(() => fake(text, { text: 'hi', more: 1 })).toThrow(/doesn't fit/); // closed
  // why, as lines: zod's issues under the headline, not its JSON
  expect(() => fake(text, { text: 'hi', more: 1 })).toThrow(
    'the canned answer doesn\'t fit the schema:\n✖ Unrecognized key: "more"',
  );
  expect(() => fake(text, { text: 5 })).toThrow(
    "the canned answer doesn't fit the schema:\n✖ Invalid input: expected string, received number\n  → at text",
  );
});

test('a canned answer overlays it; a union takes the variant the answer fits', () => {
  expect(fake(Plan, { plan: 'p', steps: [{ id: 's1', depends_on: [] }] })).toMatchObject({
    plan: 'p',
    steps: [{ id: 's1' }],
    ok: true,
  });
  expect(fake(Status, { status: 'findings', findings: ['x'] })).toEqual({ status: 'findings', findings: ['x'] });
  expect(fake(Status, { status: 'findings' })).toEqual({ status: 'findings', findings: [] });
  expect(fake(Verification, { result: { status: 'broken', report: 'r' } })).toEqual({
    result: { status: 'broken', report: 'r' },
  });
  expect(() => fake(Plan, { count: 'many' })).toThrow(/doesn't fit/);
});

function spec(name: string, tools: string[] = ['Read']): AgentSpec {
  const sandbox = tools.includes('Edit') ? 'write' : 'read';
  return {
    name,
    description: '',
    prompt: '',
    provider: 'anthropic',
    model: 'm',
    tools,
    effort: null,
    timeout: null,
    sandbox,
  };
}

function run(over: Partial<AgentRun>): AgentRun {
  return {
    spec: spec('x'),
    prompt: 'p',
    cwd: tempDir('musher-dry-'),
    label: 'x',
    resume: null,
    node: 'n',
    output: null,
    signal: new AbortController().signal,
    instructions: '',
    launch: null,
    ...over,
  };
}

async function finish(
  provider: DryRunProvider,
  r: AgentRun,
): Promise<{ events: string[]; structured: unknown; text: string; session: string }> {
  const session = provider.start(r);
  const events: string[] = [];
  const pump = (async () => {
    for await (const e of session.events as AsyncIterable<AgentEvent>) events.push(e.kind);
  })();
  const result = await session.result;
  await pump;
  return { events, structured: result.structured, text: result.text, session: await session.sessionId };
}

test('answers by node: a list by call number (the last repeats), fresh/resumed by session', async () => {
  const provider = new DryRunProvider({
    agents: {
      plan: [{ status: 'findings' }, { status: 'satisfied' }],
      q: { fresh: { status: 'findings' }, resumed: { status: 'satisfied' } },
    },
  });
  const answers = [];
  for (let i = 0; i < 3; i++) answers.push((await finish(provider, run({ node: 'plan', output: Status }))).structured);
  expect(answers).toEqual([{ status: 'findings', findings: [] }, { status: 'satisfied' }, { status: 'satisfied' }]);
  expect((await finish(provider, run({ node: 'q', output: Status }))).structured).toEqual({
    status: 'findings',
    findings: [],
  });
  expect((await finish(provider, run({ node: 'q', output: Status, resume: 'dry-q' }))).structured).toEqual({
    status: 'satisfied',
  });
});

test("a chain's node answers by its full id, else by its own id, else by its agent", async () => {
  const provider = new DryRunProvider({
    agents: {
      'mig.q': { status: 'findings' },
      q: { status: 'satisfied' },
      checker: { status: 'findings', findings: ['by agent'] },
    },
  });
  expect((await finish(provider, run({ node: 'mig.q', output: Status }))).structured).toEqual({
    status: 'findings',
    findings: [],
  });
  expect((await finish(provider, run({ node: 'notes.q', output: Status }))).structured).toEqual({
    status: 'satisfied',
  });
  expect(
    (await finish(provider, run({ node: 'notes.other', output: Status, spec: spec('checker') }))).structured,
  ).toEqual({ status: 'findings', findings: ['by agent'] });
  expect(
    (await finish(provider, run({ node: 'notes.other', output: Status, spec: spec('nobody') }))).structured,
  ).toEqual({ status: 'satisfied' }); // the schema's first variant
});

test('streams agent events, answers text without a schema, leaves a file when it can write', async () => {
  const provider = new DryRunProvider({ agents: { said: { text: 'hello' } } });
  const cwd = tempDir('musher-dry-');

  const done = await finish(
    provider,
    run({ node: 'code', label: 'code:s1', cwd, spec: spec('coder', ['Read', 'Edit']) }),
  );

  expect(done.events).toEqual([
    'agent_started',
    'agent_model',
    'agent_thinking',
    'agent_tool_call',
    'agent_text',
    'agent_finished',
  ]);
  expect([done.text, done.session]).toEqual(['[dry-run] report from code:s1', 'dry-code']);
  expect(readFileSync(join(cwd, 'code-s1.txt'), 'utf8')).toMatch(/^p\n/);
  expect((await finish(provider, run({ node: 'said' }))).text).toBe('hello');
  const reader = tempDir('musher-dry-');
  await finish(provider, run({ cwd: reader }));
  expect(existsSync(join(reader, 'x.txt'))).toBe(false);
});

test("a script's yaml merge keys share an answer", async () => {
  const { loadScript } = await import('../src/provider/dry_run.ts');
  const { writeFileSync } = await import('node:fs');
  const file = join(tempDir('musher-dry-'), 'musher.dry-run.yaml');
  writeFileSync(file, 'agents:\n  plan:\n    - &plan {plan: p, questions: [q]}\n    - {<<: *plan, questions: []}\n');
  expect(loadScript(file).agents?.plan).toEqual([
    { plan: 'p', questions: ['q'] },
    { plan: 'p', questions: [] },
  ]);
});

test('writer prompt tails change the same simulated file despite a shared prefix; identical prompts remain stable', async () => {
  const provider = new DryRunProvider();
  const cwd = tempDir('musher-dry-');
  const prefix = 'Shared runtime instructions. '.repeat(12);
  const first = run({
    node: 'fix',
    label: 'fix',
    cwd,
    spec: spec('fixer', ['Edit']),
    prompt: `${prefix}Fix quality findings.`,
  });
  await finish(provider, first);
  const initial = readFileSync(join(cwd, 'fix.txt'), 'utf8');
  const second = { ...first, prompt: `${prefix}Fix failing tests.` };
  await finish(provider, second);
  const changed = readFileSync(join(cwd, 'fix.txt'), 'utf8');
  expect(changed).not.toBe(initial);
  expect(changed.slice(0, 200)).toBe(initial.slice(0, 200));
  await finish(provider, second);
  expect(readFileSync(join(cwd, 'fix.txt'), 'utf8')).toBe(changed);
});
