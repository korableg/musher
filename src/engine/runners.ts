import { join } from 'node:path';
import type { ProviderName } from '../config/model.ts';
import type { Settings } from '../config/settings.ts';
import type { EventSink } from '../core/events.ts';
import type { AgentProvider } from '../provider/base.ts';
import type { DryRunProvider } from '../provider/dry_run.ts';
import { withInterventions, type Interventions } from '../provider/interventions.ts';
import { ProviderRunner, type AgentRunner, type ProviderFactory } from '../provider/runner.ts';
import type { RuntimeEnvironment } from '../runtime/base.ts';
import { RuntimeRouter, type RouterSettings } from '../runtime/router.ts';
import { removeRunSandbox, stopRunSandbox } from '../runtime/sbx.ts';
import { withAttachments, type Attachments } from './attachments.ts';

/** A runner for one start/resume, given its event sink. */
export type RunnerFactory = (sink: EventSink) => AgentRunner;

interface RunnersOptions {
  /** A runner of the client's own for every start/resume and for the supervisor (no interventions then). */
  runner?: RunnerFactory;
  /** The provider of each provider name instead of the runtime's (or of the dry run's). */
  providers?: ProviderFactory;
  interventions?: Interventions;
  /** The canned agents of a dry run (one per engine: their calls are counted per process). */
  dryRun: DryRunProvider;
  /** The developer's attachments: a run's calls get the ones their prompts name. */
  attachments?: Attachments;
  /** Settings for the runtime router, including the sandbox client and providers. */
  router?: RouterSettings;
  redact?: (text: string) => string;
}

export const AGENTS_LOG = 'agents.log';

export class Runners {
  /** The providers of the start/resume going on, without inboxes: the supervisor's. */
  private live: ProviderFactory | null = null;
  private prepareLive: (() => Promise<RuntimeEnvironment>) | null = null;

  constructor(
    private readonly settings: Settings,
    private readonly opts: RunnersOptions,
  ) {}

  /**
   * One start/resume's runner: `run` — whose attachments its calls get (null: none). Between its `open` and `close`
   * its providers are the supervisor's.
   */
  forRun(
    sink: EventSink,
    run: string | null = null,
    repo: string | null = null,
    workspaces: readonly string[] = [],
    runtimeEnvironment: () => Promise<RuntimeEnvironment> = async () => ({ env: {}, secret: {} }),
  ): AgentRunner {
    let detached = false;
    const prepare = async () => {
      if (detached) throw new Error('run runtime is detached');
      const env = await runtimeEnvironment();
      if (detached) throw new Error('run runtime is detached');
      return env;
    };
    if (this.opts.runner) {
      const own = this.opts.runner(sink);
      return {
        run: async (call, onSession) => {
          if (!this.settings.dryRun) await prepare();
          call.signal.throwIfAborted();
          return own.run(call, onSession);
        },
        ...(own.sandboxLaunch
          ? {
              sandboxLaunch: async (cwd: string, env: Readonly<Record<string, string>>, signal: AbortSignal) => {
                await prepare();
                signal.throwIfAborted();
                return own.sandboxLaunch!(cwd, env, signal);
              },
            }
          : {}),
        open: async () => {
          this.prepareLive = prepare;
          await own.open?.();
        },
        close: async () => {
          detached = true;
          this.prepareLive = null;
          await own.close?.();
        },
      };
    }
    const attached = run !== null && this.opts.attachments ? { shelf: this.opts.attachments, run } : null;
    const real = !this.opts.providers && !this.settings.dryRun;
    const readonly = real && attached ? [attached.shelf.dir(attached.run)] : [];
    const scope =
      run !== null && repo !== null ? { id: run, stateDir: this.settings.stateDir, repo, workspaces } : undefined;
    if (real && scope === undefined) throw new Error('real agent runner requires run id and repository');
    const logPath = join(this.settings.stateDir, AGENTS_LOG);
    const routerSettings = {
      ...this.opts.router,
      providerOptions: { logPath, runId: run, redact: this.opts.redact },
      readonly,
      run: scope,
      runtimeEnvironment: prepare,
    };
    const runtime = real ? RuntimeRouter.fromSettings(this.settings, routerSettings) : null;
    let commandRuntime: RuntimeRouter | null = null;
    let given: ProviderFactory;
    if (this.opts.providers) given = this.opts.providers;
    else if (runtime) given = (name) => runtime.provider(name);
    else given = () => this.opts.dryRun;
    const providers = (name: ProviderName): AgentProvider =>
      attached ? withAttachments(given(name), attached.shelf, attached.run) : given(name);
    const hub = this.opts.interventions;
    const runner = new ProviderRunner(
      (name) => (hub ? withInterventions(providers(name), hub) : providers(name)),
      sink,
    );
    return {
      run: async (call, onSession) => {
        if (!this.settings.dryRun) await prepare();
        call.signal.throwIfAborted();
        return runner.run(call, onSession);
      },
      sandboxLaunch: (cwd, env, signal) => {
        commandRuntime ??= runtime ?? RuntimeRouter.fromSettings(this.settings, routerSettings);
        return commandRuntime.sandboxLaunch(cwd, env, signal);
      },
      open: async () => {
        this.live = providers;
        this.prepareLive = prepare;
      },
      close: async () => {
        detached = true;
        this.live = null;
        this.prepareLive = null;
        await runtime?.close();
        if (commandRuntime && commandRuntime !== runtime) await commandRuntime.close();
      },
    };
  }

  async stop(run: string, assertOwned: () => void): Promise<void> {
    await stopRunSandbox(
      this.settings.config.runtime.sbx,
      { id: run, stateDir: this.settings.stateDir },
      this.opts.router?.sbxCall,
      assertOwned,
    );
  }

  async remove(run: string, assertOwned?: () => void): Promise<void> {
    await removeRunSandbox(
      this.settings.config.runtime.sbx,
      { id: run, stateDir: this.settings.stateDir },
      this.opts.router?.sbxCall,
      assertOwned,
    );
  }

  /** The supervisor's runner: the providers of the start/resume going on; outside one it refuses. */
  forSupervisor(sink: EventSink): AgentRunner {
    const own = this.opts.runner?.(sink);
    return {
      run: async (call, onSession) => {
        const providers = this.live;
        const prepare = this.prepareLive;
        if (prepare === null || (!own && providers === null))
          return Promise.reject(new Error("прогон сейчас не идёт: supervisor'у некуда передать сообщение"));
        if (!this.settings.dryRun) await prepare();
        if (this.prepareLive !== prepare) throw new Error('run runtime is detached');
        call.signal.throwIfAborted();
        return (own ?? new ProviderRunner(providers!, sink)).run(call, onSession);
      },
    };
  }
}
