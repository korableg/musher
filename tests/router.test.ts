/**
 * The sbx router on fake providers and a recorded sbx client: one sandbox for every call,
 * musher's instructions; sessions tagged per provider; a provider and the runtime made at the first call that needs them.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { AgentSpec } from '../src/config/agents.ts';
import { MusherConfig, resolveConfig, SbxConfig, type ProviderName } from '../src/config/model.ts';
import { settingsOf } from '../src/config/settings.ts';
import { AgentStarted, type FlowEvent } from '../src/core/events.ts';
import { Engine } from '../src/engine/api.ts';
import { Attachments } from '../src/engine/attachments.ts';
import { newOwner } from '../src/engine/lease.ts';
import { MemoryStore } from '../src/engine/memory_store.ts';
import { Runners } from '../src/engine/runners.ts';
import type { AgentReply } from '../src/flow/node.ts';
import { answerSchema } from '../src/flow/schema.ts';
import { resolvePlugins } from '../src/provider/anthropic/plugins.ts';
import type { AgentProvider, AgentResult, AgentRun, AgentSession } from '../src/provider/base.ts';
import { createProvider } from '../src/provider/create.ts';
import { DryRunProvider } from '../src/provider/dry_run.ts';
import { ProviderRunner, type AgentInvocation } from '../src/provider/runner.ts';
import { RuntimeRouter } from '../src/runtime/router.ts';
import { SbxRuntime } from '../src/runtime/sbx.ts';
import { agentRun, agentSpec, recorder } from './containers.ts';
import { agentCall, fakeFlow, FakeScenario, fakeToy, type Work } from './fake_scenario.ts';
import { tempDir, toy } from './toy.ts';

class Recording implements AgentProvider {
  readonly runs: AgentRun[] = [];
  readonly argv: string[][] = [];

  start(run: AgentRun): AgentSession {
    this.runs.push(run);
    if (run.launch !== null) this.argv.push(run.launch.argv(['cli']));
    const id = `s${this.runs.length}`;
    return {
      events: (async function* () {
        yield new AgentStarted(run.label);
      })(),
      sessionId: Promise.resolve(id),
      result: Promise.resolve<AgentResult>({ text: 'done', sessionId: id, costUsd: null, turns: 1, structured: null }),
      interrupt: async () => undefined,
    };
  }
}

/** The agents of these tests as their calls send them: `a` on anthropic, `o` on openai. */
const SPECS: Record<string, AgentSpec> = {
  a: agentSpec('read', { name: 'a', prompt: 'You are a.' }),
  o: agentSpec('read', { name: 'o', prompt: 'You are o.', provider: 'openai' }),
};

function setup(opts: { build?: (name: ProviderName) => AgentProvider } = {}) {
  const dir = tempDir();
  const sbx = recorder();
  const made: number[] = [];
  const runtime = () => {
    made.push(made.length + 1);
    return new SbxRuntime(
      SbxConfig.parse({ template: 'common-tools', pull: 'never', secrets: [] }),
      { run: { id: 'run-1', stateDir: join(dir, 'state'), repo: dir }, shared: [join(dir, 'codex')] },
      sbx.call,
    );
  };
  const providers = { anthropic: new Recording(), openai: new Recording() };
  const built: string[] = [];
  const events: FlowEvent[] = [];
  const sink = (e: FlowEvent) => void events.push(e);
  const router = new RuntimeRouter({
    runtime,
    providers: (name) => {
      built.push(name);
      return opts.build?.(name) ?? providers[name];
    },
    extra: (name) =>
      name === 'openai' ? { shared: [join(dir, 'codex')], env: { CODEX_HOME: join(dir, 'codex') } } : {},
  });
  const runner = new ProviderRunner((name) => router.provider(name), sink);
  return { dir, router, runner, providers, sbx, built, events, made };
}

function call(agent: string, cwd: string, resume: string | null = null): AgentInvocation<string> {
  const spec = SPECS[agent] ?? agentSpec('read', { name: agent });
  return {
    spec,
    node: agent,
    label: agent,
    cwd,
    output: null,
    prompt: 'p',
    resume,
    continuePrompt: null,
    signal: new AbortController().signal,
  };
}

describe('RuntimeRouter', () => {
  test('each agent on its provider, in the sandbox of the run, its session tagged', async () => {
    const { dir, runner, providers, sbx, events } = setup();

    const first = await runner.run(call('o', dir), () => undefined);
    const again = await runner.run(call('o', dir, first.sessionId), () => undefined);
    const moved = await runner.run(call('a', dir, again.sessionId), () => undefined);

    expect([first.sessionId, again.sessionId, moved.sessionId]).toEqual(['openai:s1', 'openai:s2', 'anthropic:s1']);
    expect(providers.openai.runs.map((r) => r.resume)).toEqual([null, 's1']);
    expect(providers.anthropic.runs.map((r) => r.resume)).toEqual([null]); // an openai thread is never handed to anthropic
    const runs = [...providers.openai.runs, ...providers.anthropic.runs];
    expect(runs.every((r) => r.launch !== null && r.instructions.includes('# Environment'))).toBe(true);
    const names = runs.map((r) => r.launch?.name);
    expect(new Set(names).size).toBe(1); // one sandbox for every call
    expect(sbx.calls.filter((args) => args[0] === 'create')).toHaveLength(1);
    expect(events.filter((e) => e.kind === 'agent_started')).toHaveLength(3);
    const codex = join(dir, 'codex');
    expect(providers.openai.argv[0]).toContain(`CODEX_HOME=${codex}`); // the provider's home, its calls only
    expect(providers.anthropic.argv[0]?.join(' ')).not.toContain('CODEX_HOME');
  });

  test('the instructions: preamble, environment, role — in that order', async () => {
    const { dir, runner, providers } = setup();
    await runner.run(call('a', dir), () => undefined);

    const text = providers.anthropic.runs[0]?.instructions ?? '';
    expect(text.indexOf('`a` agent')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('`a` agent')).toBeLessThan(text.indexOf('# Environment'));
    expect(text.indexOf('# Environment')).toBeLessThan(text.indexOf('# Your role: a'));
    expect(text).toContain('You are a.');
    expect(text).toContain('read-only');
  });

  test('nothing is made until a call needs it: then its provider and the runtime, once; close stops it', async () => {
    const { dir, router, runner, built, sbx, made } = setup();
    await router.close(); // nothing started: nothing to do
    expect([built, sbx.calls, made]).toEqual([[], [], []]);

    await Promise.all([runner.run(call('a', dir), () => undefined), runner.run(call('a', dir), () => undefined)]);
    await runner.run(call('a', dir), () => undefined);

    expect(built).toEqual(['anthropic']);
    expect(made).toEqual([1]);
    expect(sbx.calls.filter((c) => c[0] === 'version')).toHaveLength(1);
    await router.close();
    await router.close();
  });

  test("a provider that can't be built fails its call, not the others'; the next call builds it anew", async () => {
    let refused = true;
    const { dir, runner, sbx, built } = setup({
      build: (name) => {
        if (name === 'openai' && refused) throw new Error('no Codex login for musher');
        return new Recording();
      },
    });

    await expect(runner.run(call('o', dir), () => undefined)).rejects.toThrow(/no Codex login/);
    expect(sbx.calls.some((c) => c[0] === 'version')).toBe(false); // nothing started
    expect((await runner.run(call('a', dir), () => undefined)).sessionId).toBe('anthropic:s1');
    refused = false;
    expect((await runner.run(call('o', dir), () => undefined)).sessionId).toBe('openai:s1');
    expect(built).toEqual(['openai', 'anthropic', 'openai']);
  });

  test('sbx down fails the call; the next call tries the runtime again', async () => {
    const { dir, runner, sbx, made } = setup();
    sbx.answers.version = { code: 1, out: 'sbx offline' };

    await expect(runner.run(call('a', dir), () => undefined)).rejects.toThrow(/sbx is not available/);
    sbx.answers.version = { code: 0, out: '1.0.0' };
    expect((await runner.run(call('a', dir), () => undefined)).sessionId).toBe('anthropic:s1');
    expect(made).toEqual([1, 2]);
  });

  test('a provider used through provider(name) before any call waits for it', async () => {
    const { dir, router, providers, sbx } = setup();
    const session = router.provider('anthropic').start(agentRun(agentSpec(), dir, 'x'));

    expect(await session.sessionId).toBe('s1');
    expect((await session.result).text).toBe('done');
    expect(providers.anthropic.runs[0]?.launch).not.toBeNull();
    expect(sbx.calls[0]?.[0]).toBe('version'); // the runtime started first
    expect(router.provider('anthropic')).not.toBe(router.provider('openai'));
  });

  test('cancellation at the end of preparation prevents the provider from starting', async () => {
    const controller = new AbortController();
    const provider = new Recording();
    const launch = { name: 'vm', env: {}, argv: (argv: readonly string[]) => [...argv] };
    const router = new RuntimeRouter({
      providers: () => provider,
      runtime: () => ({
        start: async () => undefined,
        prepare: async () => {
          controller.abort();
          return { launch, instructions: '' };
        },
        command: async () => launch,
        stop: async () => undefined,
      }),
    });
    const run = { ...agentRun(agentSpec(), tempDir()), signal: controller.signal };
    const session = router.provider('anthropic').start(run);
    await expect(session.result).rejects.toThrow('aborted before agent launch');
    await router.close();
    expect(provider.runs).toEqual([]);
  });

  test('the caller receives synchronous provider start errors', async () => {
    const { dir, runner } = setup({
      build: () => ({
        start: () => {
          throw new Error('boom');
        },
      }),
    });

    await expect(runner.run(call('a', dir), () => undefined)).rejects.toThrow('boom');
  });

  test("a run's sandbox gets its attachments dir, read-only at the same path", async () => {
    const dir = tempDir();
    const sbx = { template: 'common-tools', claude_home: join(dir, 'claude') };
    const config = resolveConfig(MusherConfig.parse({ runtime: { sbx } }), dir);
    const settings = settingsOf(config, {}, join(dir, 'state'));
    const calls = recorder();
    const provider = new Recording();
    const shelf = new Attachments(settings.stateDir, new MemoryStore());
    const runners = new Runners(settings, {
      dryRun: new DryRunProvider(),
      attachments: shelf,
      router: { sbxCall: calls.call, providers: () => provider },
    });

    const runner = runners.forRun(() => undefined, 'run-1', dir);
    await runner.open?.();
    await runner.run(call('a', dir), () => undefined);
    await runner.close?.();

    const mounted = shelf.dir('run-1');
    expect(calls.calls.find((args) => args[0] === 'create')).toContain(`${mounted}:ro`);
    expect(mounted).toBe(join(settings.stateDir, 'attachments', 'run-1'));
  });

  test('fromSettings: sbx is required by the first call; unknown providers are refused', async () => {
    const dir = tempDir();
    const config = resolveConfig(MusherConfig.parse({}), dir);
    const router = RuntimeRouter.fromSettings(settingsOf(config, {}, join(dir, 'state')), {
      providers: () => new Recording(),
      run: { id: 'run-1', stateDir: join(dir, 'state'), repo: dir },
      sbxCall: async () => ({ code: 1, out: 'sbx offline' }),
    });
    const runner = new ProviderRunner(
      (name) => router.provider(name),
      () => undefined,
    );
    await expect(runner.run(call('a', dir), () => undefined)).rejects.toThrow(/sbx is not available/);
    await expect(createProvider('gemini', config.providers)).rejects.toThrow(/unknown provider "gemini"/);
  });
});

describe('plugins', () => {
  test('plugins resolve by installed name; a path is a plugin dir', () => {
    const dir = tempDir();
    const installed = join(dir, 'installed_plugins.json');
    writeFileSync(
      installed,
      JSON.stringify({ version: 2, plugins: { 'skills@market': [{ installPath: '/p/skills/1.0' }] } }),
    );

    expect(resolvePlugins(['skills@market', '/my/plugin'], installed)).toEqual(['/p/skills/1.0', '/my/plugin']);
    expect(() => resolvePlugins(['other@market'], installed)).toThrow(/not installed/);
    expect(() => resolvePlugins(['skills@market'], join(dir, 'nope.json'))).toThrow(/can't read/);
  });
});

describe("the engine's runner", () => {
  const work: Work = {
    outcomes: ['done'],
    step: (s) => (s.do(agentCall('writer', 'Work.')), { outcome: 'done', state: s.state }),
  };
  const scenarioOf = () => {
    const fake = new FakeScenario({ f: fakeFlow('work', { work }, { work: 'end' }) });
    return () => fake;
  };

  async function drain(events: AsyncIterable<FlowEvent>): Promise<FlowEvent[]> {
    const all: FlowEvent[] = [];
    for await (const event of events) all.push(event);
    return all;
  }

  test('is opened before the run and closed after it', async () => {
    const t = toy();
    const steps: string[] = [];
    const engine = await Engine.open({
      settings: t.settings,
      scenario: scenarioOf(),
      store: new MemoryStore(),
      runner: () => ({
        run: async <T>(): Promise<AgentReply<T>> => {
          steps.push('run');
          return { value: { text: 'x' } as T, text: 'x', sessionId: null, costUsd: null };
        },
        open: async () => void steps.push('open'),
        close: async () => void steps.push('close'),
      }),
    });

    const events = await drain(engine.start({ repo: t.dir }));

    expect(events.at(-1)?.kind).toBe('done');
    expect(steps).toEqual(['open', 'run', 'close']);
    await engine.close();
  });

  test('real agents without sbx: the first agent node fails, resumable — nothing is refused before the run', async () => {
    const t = toy({ dryRun: false });
    t.settings.config.runtime.sbx.binary = join(t.dir, 'missing-sbx');
    const engine = await Engine.open({ settings: t.settings, scenario: scenarioOf(), store: new MemoryStore() });

    const events = await drain(engine.start({ repo: t.dir }));

    expect(events.at(-1)).toMatchObject({
      kind: 'failed',
      node: 'work',
      error: expect.stringContaining('sbx is not available'),
    });
    expect(engine.status()).toMatchObject([{ status: 'failed', node: 'work' }]);
    await engine.close();
  });

  test("an answer off its schema fails the call: the headline first, zod's issues under it", async () => {
    const off: AgentProvider = {
      start: (run) => ({
        events: (async function* () {
          yield new AgentStarted(run.label);
        })(),
        sessionId: Promise.resolve('s1'),
        result: Promise.resolve<AgentResult>({
          text: '',
          sessionId: 's1',
          costUsd: null,
          turns: 1,
          structured: { title: 3 },
        }),
        interrupt: async () => undefined,
      }),
    };
    const output = answerSchema({
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
      additionalProperties: false,
    });
    const runner = new ProviderRunner(
      () => off,
      () => undefined,
    );
    await expect(runner.run({ ...call('a', tempDir()), output }, () => undefined)).rejects.toThrow(
      "a: the answer doesn't fit its schema:\n✖ Invalid input: expected string, received number\n  → at title",
    );
  });
});

test('executor finalizes under lease, including completed-run resume; takeover prevents finalization', async () => {
  const make = () =>
    fakeToy({
      f: fakeFlow(
        'work',
        { work: { outcomes: ['done'], step: (s) => ({ outcome: 'done', state: s.state }) } },
        { work: 'end' },
      ),
    });
  const f = await make();
  const tokens: string[] = [];
  const executor = f.executor('f', {
    finalize: async (assertOwned) => {
      assertOwned();
      const lease = f.t.store.owner('held');
      expect(lease).not.toBeNull();
      tokens.push(lease!.token);
    },
  });
  await executor.start({ id: 'held', repo: f.t.dir });
  expect(f.t.store.owner('held')).toBeNull();
  await executor.resume('held');
  expect(tokens).toHaveLength(2);
  expect(tokens[0]).not.toBe(tokens[1]);
  await f.session.close();

  const lost = await make();
  let cleaned = false;
  const taken = lost.executor('f', {
    finalize: async (assertOwned) => {
      lost.t.store.claim('lost', newOwner(), () => false);
      assertOwned();
      cleaned = true;
    },
  });
  await expect(taken.start({ id: 'lost', repo: lost.t.dir })).rejects.toThrow('перехвачен');
  expect(cleaned).toBe(false);
  expect(lost.t.store.owner('lost')).not.toBeNull();
  await lost.session.close();
});

test('host Codex home is mounted and passed to exec independently of sandbox HOME for both providers', async () => {
  const dir = tempDir();
  const codexHome = join(dir, 'host-logins', 'codex');
  const claudeHome = join(dir, 'host-logins', 'claude');
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const config = resolveConfig(
    MusherConfig.parse({
      runtime: {
        sbx: { template: 'common-tools', claude_home: claudeHome, env: { HOME: '/home/agent' }, secrets: [] },
      },
      providers: { openai: { home: codexHome } },
    }),
    dir,
  );
  const calls = recorder();
  const providers = { anthropic: new Recording(), openai: new Recording() };
  const router = RuntimeRouter.fromSettings(settingsOf(config), {
    run: { id: 'shared-homes', stateDir: join(dir, 'state'), repo },
    providers: (name) => providers[name],
    sbxCall: calls.call,
  });
  const runner = new ProviderRunner(
    (name) => router.provider(name),
    () => undefined,
  );
  try {
    await runner.run(call('a', repo), () => undefined);
    await runner.run(call('o', repo), () => undefined);
    const creates = calls.calls.filter((args) => args[0] === 'create');
    expect(creates).toHaveLength(1);
    expect(creates[0]?.slice(0, 2)).toEqual(['create', 'shell']);
    expect(creates[0]).toContain(codexHome);
    expect(creates[0]).not.toContain(`${codexHome}:ro`);
    expect(creates[0]).toContain(claudeHome);
    expect(creates[0]).toContain(`CODEX_HOME=${codexHome}`);
    expect(creates[0]).toContain('HOME=/home/agent');
    expect(providers.openai.argv[0]).toContain(`CODEX_HOME=${codexHome}`);
    expect(providers.openai.argv[0]).toContain('HOME=/home/agent');
    expect(providers.openai.runs[0]?.launch?.name).toBe(providers.anthropic.runs[0]?.launch?.name);
    expect(providers.anthropic.argv[0]).toContain(`CLAUDE_CONFIG_DIR=${claudeHome}`);
  } finally {
    await router.close();
  }
});
