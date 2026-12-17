import { mkdirSync } from 'node:fs';
import type { ProviderName } from '../config/model.ts';
import type { Settings } from '../config/settings.ts';
import { deferred } from '../core/queue.ts';
import { resolvePlugins } from '../provider/anthropic/plugins.ts';
import { AgentRunError, type AgentProvider, type AgentRun, type AgentSession, type Launch } from '../provider/base.ts';
import { createProvider, type ProviderOptions } from '../provider/create.ts';
import type { AgentRuntime, RuntimeEnvironment, RuntimeExtra, RuntimeRun } from './base.ts';
import { SbxRuntime, type SbxCall } from './sbx.ts';

interface RouterOptions {
  /** The runtime, made at the first call (a runtime musher.yaml doesn't allow fails that call). */
  runtime: () => AgentRuntime;
  /** A provider by name (built once per router, at its first call). */
  providers: (name: ProviderName) => AgentProvider | Promise<AgentProvider>;
  /** What a call on this provider mounts besides the rest: its home, plugins, variables. */
  extra?: (name: ProviderName) => RuntimeExtra;
}

export interface RouterSettings {
  runtimeEnvironment?: () => Promise<RuntimeEnvironment>;
  run?: RuntimeRun;
  providerOptions?: ProviderOptions;
  sbxCall?: SbxCall;
  providers?: (name: ProviderName) => AgentProvider | Promise<AgentProvider>; // default: `createProvider`
  readonly?: readonly string[]; // host dirs every container of the router gets read-only at the same path
}

interface RuntimeProvider {
  provider: AgentProvider;
  runtime: AgentRuntime;
  extra: RuntimeExtra;
}

export class RuntimeRouter {
  private shutdown = new AbortController();
  private readonly building = new Map<ProviderName, Promise<RuntimeProvider>>();
  private started: Promise<AgentRuntime> | null = null; // the runtime, made and started by the first provider built

  constructor(private readonly opts: RouterOptions) {}

  async sandboxLaunch(cwd: string, env: Readonly<Record<string, string>>, signal: AbortSignal): Promise<Launch> {
    const active = AbortSignal.any([signal, this.shutdown.signal]);
    active.throwIfAborted();
    const runtime = await this.runtime();
    active.throwIfAborted();
    return runtime.command(cwd, env, active);
  }

  /** The router musher.yaml describes: its runtime, the providers' homes and plugins mounted into their calls. */
  static fromSettings(settings: Settings, opts: RouterSettings = {}): RuntimeRouter {
    const config = settings.config;
    const claudeHome = config.runtime.sbx.claude_home;
    const homes: Record<ProviderName, () => RuntimeExtra> = {
      anthropic: () => ({
        shared: [claudeHome],
        readonly: resolvePlugins(config.providers.anthropic.plugins),
        env: { CLAUDE_CONFIG_DIR: claudeHome },
      }),
      openai: () => ({ shared: [config.providers.openai.home], env: { CODEX_HOME: config.providers.openai.home } }),
    };
    return new RuntimeRouter({
      runtime: () => {
        if (!opts.run) throw new Error('runtime router requires a run id and repository');
        return new SbxRuntime(
          config.runtime.sbx,
          {
            run: opts.run,
            skillsRoot: config.skills?.root,
            runtimeEnvironment: opts.runtimeEnvironment,
            shared: [claudeHome, config.providers.openai.home],
            readonly: [...(opts.readonly ?? []), ...resolvePlugins(config.providers.anthropic.plugins)],
            env: { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: config.providers.openai.home },
          },
          opts.sbxCall,
        );
      },
      providers: opts.providers ?? ((name) => createProvider(name, config.providers, opts.providerOptions)),
      extra: (name) => homes[name](),
    });
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled(this.building.values());
    const started = this.started;
    this.started = null;
    this.building.clear();
    try {
      const runtime = await started?.catch(() => null);
      await runtime?.stop();
    } finally {
      this.shutdown = new AbortController();
    }
  }

  /** Each session waits for its provider and the shared runtime. A failed build can be retried. */
  provider(name: ProviderName): AgentProvider {
    return {
      start: (run) =>
        pendingSession(
          async (run) => {
            const { provider, runtime, extra } = await this.build(name);
            run.signal.throwIfAborted();
            const prepared = await runtime.prepare(run, extra);
            run.signal.throwIfAborted();
            return provider.start({ ...run, ...prepared });
          },
          run,
          this.shutdown.signal,
        ),
    };
  }

  private build(name: ProviderName): Promise<RuntimeProvider> {
    let built = this.building.get(name);
    if (built === undefined) {
      const signal = this.shutdown.signal;
      built = (async () => {
        const extra = this.opts.extra?.(name) ?? {};
        for (const dir of extra.shared ?? []) mkdirSync(dir, { recursive: true });
        const provider = await this.opts.providers(name);
        signal.throwIfAborted();
        const runtime = await this.runtime();
        signal.throwIfAborted();
        return { provider, runtime, extra };
      })();
      built.catch(() => this.building.delete(name)); // failed: the next call tries again
      this.building.set(name, built);
    }
    return built;
  }

  /** The runtime made and started, once (later calls wait for the first); a failed one is made again by the next. */
  private runtime(): Promise<AgentRuntime> {
    this.started ??= (async () => {
      const runtime = this.opts.runtime();
      await runtime.start();
      return runtime;
    })().catch((error: unknown) => {
      this.started = null;
      throw error;
    });
    return this.started;
  }
}

function pendingSession(
  start: (run: AgentRun) => Promise<AgentSession>,
  run: AgentRun,
  shutdown: AbortSignal,
): AgentSession {
  const controller = new AbortController();
  const signal = AbortSignal.any([run.signal, controller.signal, shutdown]);
  const stopped = deferred<never>();
  let active: AgentSession | null = null;
  const abort = () => stopped.reject(new AgentRunError(run.label, 'aborted before agent launch'));
  if (signal.aborted) abort();
  signal.addEventListener('abort', abort, { once: true });
  const effective = { ...run, signal };
  const built = Promise.resolve()
    .then(() => {
      signal.throwIfAborted();
      return start(effective);
    })
    .then((session) => {
      active = session;
      session.result.catch(() => undefined);
      return session;
    });
  const session = Promise.race([built, stopped.promise]);
  const result = session.then((session) => session.result).finally(() => signal.removeEventListener('abort', abort));
  result.catch(() => undefined);
  const sessionId = session.then((session) => session.sessionId);
  sessionId.catch(() => undefined);
  return {
    events: (async function* () {
      yield* (await session).events;
    })(),
    sessionId,
    result,
    interrupt: async () => {
      if (active !== null) await active.interrupt();
      else controller.abort();
    },
  };
}
