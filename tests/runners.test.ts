/** The engine's runners: a start/resume's, with inboxes; the supervisor's, on that run's providers while it is open. */

import { describe, expect, test } from 'bun:test';
import { deferred } from '../src/core/queue.ts';
import { Runners } from '../src/engine/runners.ts';
import type { AgentProvider, AgentRun } from '../src/provider/base.ts';
import { DryRunProvider } from '../src/provider/dry_run.ts';
import { Interventions } from '../src/provider/interventions.ts';
import type { AgentInvocation } from '../src/provider/runner.ts';
import { agentSpec } from './containers.ts';
import { toy } from './toy.ts';

const call = (agent: string): AgentInvocation<string> => ({
  spec: agentSpec('read', { name: agent }),
  node: 'n',
  label: 'n',
  cwd: '.',
  output: null,
  prompt: 'go',
  resume: null,
  continuePrompt: null,
  signal: new AbortController().signal,
});

/** The dry run's provider, the prompts it was given recorded. */
function recording(): { provider: AgentProvider; prompts: string[] } {
  const inner = new DryRunProvider();
  const prompts: string[] = [];
  return { prompts, provider: { start: (run: AgentRun) => (prompts.push(run.prompt), inner.start(run)) } };
}

describe('runners', () => {
  test("the supervisor's runner works on the open run's providers, and refuses outside a run", async () => {
    const t = toy();
    const { provider, prompts } = recording();
    const runners = new Runners(t.settings, { providers: () => provider, dryRun: new DryRunProvider() });
    const supervisor = runners.forSupervisor(() => undefined);

    await expect(supervisor.run(call('checker'), () => undefined)).rejects.toThrow(/прогон сейчас не идёт/);

    const run = runners.forRun(() => undefined);
    await run.open?.();
    expect((await supervisor.run(call('checker'), () => undefined)).text).toBe('[dry-run] report from n');
    await run.close?.();

    await expect(supervisor.run(call('checker'), () => undefined)).rejects.toThrow(/прогон сейчас не идёт/);
    expect(prompts).toEqual(['go']);
  });

  test("a run's agents get an inbox; the supervisor's calls don't", async () => {
    const t = toy();
    const { provider } = recording();
    const opened: string[] = []; // the inboxes open at each change
    const interventions = new Interventions();
    interventions.subscribe(() => opened.push(...interventions.running));
    const runners = new Runners(t.settings, { providers: () => provider, interventions, dryRun: new DryRunProvider() });
    const run = runners.forRun(() => undefined);
    await run.open?.();

    await run.run(call('checker'), () => undefined);
    expect(opened).toContain('n'); // the call's label
    opened.length = 0;
    await runners.forSupervisor(() => undefined).run(call('checker'), () => undefined);
    expect(opened).toEqual([]);
    await run.close?.();
  });

  test('a real exec in a dry run creates the shared sandbox without starting an agent', async () => {
    const t = toy();
    const settings = {
      ...t.settings,
      config: {
        ...t.settings.config,
        runtime: {
          ...t.settings.config.runtime,
          sbx: { ...t.settings.config.runtime.sbx, template: 'common-tools' },
        },
      },
    };
    const commands: string[][] = [];
    const runners = new Runners(settings, {
      dryRun: new DryRunProvider(),
      router: {
        sbxCall: async (args) => {
          commands.push([...args]);
          return { code: 0, out: '' };
        },
      },
    });
    const run = runners.forRun(() => undefined, 'run-1', t.dir);
    expect(commands).toEqual([]);
    const launch = await run.sandboxLaunch?.(t.dir, { MINE: 'fixture-value' }, new AbortController().signal);
    expect(launch?.argv(['true'])).toContain('sbx');
    expect(commands.some((args) => args[0] === 'create')).toBe(true);
    await run.close?.();
  });

  test("a client's own runner serves agents, exec and supervisor through the runtime gate", async () => {
    const t = toy({ dryRun: false });
    const ready = deferred<{ env: Record<string, string>; secret: Record<string, string> }>();
    const entered = deferred<void>();
    const lifecycle: string[] = [];
    let launches = 0;
    const sessions: string[] = [];
    const runners = new Runners(t.settings, {
      dryRun: new DryRunProvider(),
      runner: () => ({
        run: (invocation, onSession) => t.runner.run(invocation, onSession),
        sandboxLaunch: (cwd, env, signal) => {
          launches++;
          return t.runner.sandboxLaunch(cwd, env, signal);
        },
        open: async () => {
          lifecycle.push('open');
        },
        close: async () => {
          lifecycle.push('close');
        },
      }),
    });
    const run = runners.forRun(
      () => undefined,
      null,
      null,
      [],
      () => {
        entered.resolve();
        return ready.promise;
      },
    );
    const supervisor = runners.forSupervisor(() => undefined);
    await run.open?.();
    const agent = run.run({ ...call('checker'), label: 'agent' }, (session) => sessions.push(session));
    const supervising = supervisor.run({ ...call('checker'), label: 'supervisor' }, (session) =>
      sessions.push(session),
    );
    const command = run.sandboxLaunch!('.', { MINE: 'fixture-value' }, new AbortController().signal);
    await entered.promise;
    expect(t.runner.calls).toEqual([]);
    expect(launches).toBe(0);
    ready.resolve({ env: {}, secret: {} });
    try {
      const [answer, reply, launch] = await Promise.all([agent, supervising, command]);
      expect(answer.text).toBe('[dry-run] report from agent');
      expect(reply.text).toBe('[dry-run] report from supervisor');
      expect(t.runner.calls.map((invocation) => invocation.label).sort()).toEqual(['agent', 'supervisor']);
      expect(sessions).toHaveLength(2);
      expect(launch.argv(['true'])).toEqual(['true']);
      expect(launch.env).toEqual({ MINE: 'fixture-value' });
      expect(launches).toBe(1);
    } finally {
      await run.close?.();
    }
    expect(lifecycle).toEqual(['open', 'close']);
    await expect(supervisor.run(call('checker'), () => undefined)).rejects.toThrow(/прогон сейчас не идёт/);
  });
});
