/**
 * Runs an agent as a Codex thread: `codex app-server` in the run's sandbox (`sbx exec -i … codex app-server
 * --listen stdio://`), driven over JSON-RPC (`codex_client.ts`).
 *
 * One `start()` is one turn: the thread is started (or resumed: `run.resume`), the prompt goes in as a turn with the
 * answer's strict JSON schema, the turn's final answer is the result. The developer's dialog is turns of their own on
 * the same thread (`withInterventions` starts them with `resume`): `interrupt()` stops the running turn, which then
 * settles with what it said so far.
 *
 * The developer's images (`AgentRun.attachments`) go into the turn as `localImage` inputs after its text: their
 * paths are the host's, mounted into the sandbox at the same place.
 *
 * `run.instructions` become the thread's developer instructions (a resumed thread isn't sent them again); the repo's
 * AGENTS.md discovery, Codex's hooks, sandbox and approvals are off — the sandbox is the isolation. CODEX_HOME is
 * musher's own (`providers.openai.home`), logged in separately — never a copy of `~/.codex`; without a login the
 * provider refuses to be built.
 */

import { join } from 'node:path';
import { expand, type Effort, type ProvidersSettings } from '../../config/model.ts';
import { errorMessage } from '../../core/errors.ts';
import { AgentFinished, AgentModel, AgentStarted, AgentToolFailed } from '../../core/events.ts';
import { deferred } from '../../core/queue.ts';
import {
  AgentRunError,
  type AgentProvider,
  type AgentResult,
  type AgentRun,
  type AgentSession,
  type Launch,
} from '../base.ts';
import type { ProviderOptions } from '../create.ts';
import { DEFAULT_BLOCK_LINES } from '../stream.ts';
import { DRAIN_SECONDS, TurnControl, type TurnProcess } from '../turn.ts';
import { codexAuthStatus } from './auth.ts';
import { CodexClient, spawnTransport, type CodexTransport } from './codex_client.ts';
import type { TurnCompletedNotification, UserInput } from './codex_protocol/v2/index.ts';
import { EventTranslator } from './events.ts';
import { CODEX_PROTOCOL_VERSION } from './protocol_version.ts';
import { outputSchema } from './schema.ts';

export type OpenAIOptions = ProvidersSettings['openai'];

interface OpenAIProviderOptions extends ProviderOptions {
  drain?: number; // seconds an interrupted turn gets to stop before its process is killed
  shutdownGrace?: number; // milliseconds per shutdown stage (tests use a shorter bound)
  /** How the app-server process is started (tests put a fake one here). */
  spawn?: (argv: readonly string[], env: Readonly<Record<string, string | undefined>>) => CodexTransport;
}

export class OpenAIProvider implements AgentProvider {
  /** CODEX_HOME of the runtime: musher's own login and config.toml. */
  readonly home: string;
  readonly logPath: string | null;
  readonly redact: (text: string) => string;
  readonly maxBlockLines: number | null;
  readonly spawn: NonNullable<OpenAIProviderOptions['spawn']>;
  readonly drain: number;
  readonly runId: string | null;
  readonly shutdownGrace: number;

  constructor(
    readonly config: OpenAIOptions,
    opts: OpenAIProviderOptions = {},
  ) {
    this.home = expand(config.home);
    const problem = homeProblem(this.home);
    if (problem !== null) throw new Error(problem);
    this.logPath = opts.logPath ?? null;
    this.redact = opts.redact ?? ((text) => text);
    this.maxBlockLines = opts.maxBlockLines === undefined ? DEFAULT_BLOCK_LINES : opts.maxBlockLines;
    this.spawn = opts.spawn ?? spawnTransport;
    this.drain = opts.drain ?? DRAIN_SECONDS;
    this.runId = opts.runId ?? null;
    this.shutdownGrace = opts.shutdownGrace ?? 2000;
  }

  start(run: AgentRun): AgentSession {
    const control = new TurnControl(run, this);
    return control.start(new CodexSession(run, this, control));
  }
}

/** The runtime's command line in the sandbox; `config` goes to it as `--config key=<TOML value>` flags. */
export function codexCommand(config: OpenAIOptions): string[] {
  const flags = flatten(config.config).flatMap(([key, value]) => ['--config', `${key}=${JSON.stringify(value)}`]);
  return [config.command ?? 'codex', ...flags, 'app-server', '--listen', 'stdio://'];
}

/**
 * musher's CODEX_HOME has no login: a separate one, never a copy of `~/.codex/auth.json` — rotating its refresh token
 * would log the developer's own Codex out.
 */
export function homeProblem(home: string): string | null {
  const status = codexAuthStatus(home);
  return status.ok ? null : status.detail;
}

/** musher's effort scale on Codex's: `max` is Codex's `xhigh`. */
function codexEffort(effort: Effort): string {
  return effort === 'max' ? 'xhigh' : effort;
}

// --- one agent call -----------------------------------------------------------------------------------------------

class CodexSession implements TurnProcess {
  readonly interruptMethod = 'turn/interrupt';
  private readonly turnId = deferred<string | null>();
  private readonly completed = deferred<TurnCompletedNotification>();
  private readonly translator: EventTranslator;
  private client: CodexClient | null = null;
  private threadId: string | null = null;
  private pumpWork: Promise<void> = Promise.resolve();

  constructor(
    private readonly run: AgentRun,
    private readonly provider: OpenAIProvider,
    private readonly control: TurnControl,
  ) {
    this.translator = new EventTranslator(
      run.label,
      (event) => control.events.push(event),
      provider.maxBlockLines,
      Boolean(run.scenarioPresentation && run.output !== null),
      provider.redact,
    );
  }

  async interrupt(): Promise<void> {
    const turnId = await this.turnId.promise;
    if (turnId === null || this.client === null || this.threadId === null) return;
    await this.client.request(this.interruptMethod, { threadId: this.threadId, turnId });
  }

  async close(force: boolean): Promise<void> {
    this.turnId.resolve(null);
    if (this.client !== null) {
      const shutdown = await this.client.close(this.provider.shutdownGrace, force);
      this.control.log.write('app-server transport shutdown', {
        shutdown,
        shutdown_ok: shutdown !== 'unresponsive',
        level: shutdown === 'unresponsive' ? 'error' : 'info',
      });
    }
    await this.pumpWork;
    this.translator.finish(false);
  }

  async work(): Promise<AgentResult> {
    const { run } = this;
    const began = performance.now();
    this.control.events.push(new AgentStarted(run.label, run.spec.name));
    if (run.launch === null)
      throw new AgentRunError(run.label, 'no container: agents run only through the runtime router');
    const client = await this.connect(run.launch);

    if (run.skillPlugin) {
      const root = join(run.skillPlugin, 'skills');
      await client.request('skills/extraRoots/set', { extraRoots: [root] });
      const { data } = await client.request('skills/list', { cwds: [run.cwd], forceReload: true });
      const skills = data.find((entry) => entry.cwd === run.cwd)?.skills ?? [];
      for (const id of run.spec.skills ?? []) {
        const file = join(root, id, 'SKILL.md');
        const discovered = skills.some(
          (skill) =>
            skill.enabled && skill.path === file && (skill.name === id || skill.name === `musher-shared:${id}`),
        );
        if (!discovered) throw new AgentRunError(run.label, `Codex did not discover shared skill ${id} at ${file}`);
      }
    }
    const params = this.threadParams();
    const opened =
      run.resume !== null
        ? await client.request('thread/resume', { threadId: run.resume, ...params })
        : await client.request('thread/start', { ...params, developerInstructions: run.instructions || null });
    this.threadId = opened.thread.id;
    this.control.sessionId.resolve(opened.thread.id);
    // the spec's effort goes with the turn and wins over the thread's
    const effort = run.spec.effort !== null ? codexEffort(run.spec.effort) : (opened.reasoningEffort ?? '');
    this.control.events.push(new AgentModel(run.label, opened.model, effort));

    const turn = await client.request('turn/start', {
      threadId: opened.thread.id,
      input: [
        textInput(run.prompt),
        ...(run.attachments ?? [])
          .filter((a) => a.kind === 'image')
          .map((a): UserInput => ({ type: 'localImage', path: a.path })),
      ],
      ...(run.spec.effort !== null ? { effort: codexEffort(run.spec.effort) } : {}),
      ...(run.output !== null ? { outputSchema: outputSchema(run.output.json) } : {}),
    });
    this.turnId.resolve(turn.turn.id);
    return this.answer(await this.completed.promise, opened.thread.id, began);
  }

  /** `codex app-server` started in the run's sandbox, past its handshake. */
  private async connect(launch: Launch): Promise<CodexClient> {
    const { provider } = this;
    const argv = launch.argv(codexCommand(provider.config));
    let transport: CodexTransport;
    try {
      transport = provider.spawn(argv, { ...process.env, ...launch.env });
    } catch (error) {
      if (error instanceof Error) this.control.termination.spawnError = (error as NodeJS.ErrnoException).code;
      throw error;
    }
    this.control.termination = transport.termination ?? {};
    this.control.log.phase = 'initialize';
    const client = new CodexClient(transport, {
      onStderr: (line) => this.control.log.stderr(line),
      redact: provider.redact,
    });
    this.client = client;
    this.pumpWork = this.pump(client);
    const initialized = await client.request('initialize', {
      clientInfo: { name: 'musher', title: 'musher', version: '0.1.0' },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    // The app-server identifies itself under the client's name (e.g. musher/<version>) or codex/<version>.
    const actual = /^[^\s/]+\/(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\s|$)/.exec(initialized?.userAgent ?? '')?.[1];
    if (actual && actual !== CODEX_PROTOCOL_VERSION) {
      this.control.log.write('app-server protocol version mismatch', {
        level: 'warning',
        code: 'codex_protocol_version_mismatch',
        expected: CODEX_PROTOCOL_VERSION,
        actual,
      });
    }
    client.notify('initialized');
    this.control.log.phase = 'work';
    return client;
  }

  /** The completed turn as the call's result (`AgentFinished` said), or why the call failed. */
  private answer(end: TurnCompletedNotification, threadId: string, began: number): AgentResult {
    const { run } = this;
    this.translator.finish(
      end.turn.status === 'completed' &&
        this.translator.error === null &&
        !this.control.interrupted &&
        !run.signal.aborted,
    );
    const error =
      this.translator.error ?? (end.turn.status === 'failed' ? end.turn.error?.message || 'turn failed' : null);
    if (error !== null) throw new AgentRunError(run.label, error);
    if (end.turn.status === 'interrupted' && !this.control.interrupted)
      throw new AgentRunError(run.label, 'the turn was interrupted');
    const text = this.translator.finalResponse;
    let structured: unknown = null;
    if (run.output !== null && end.turn.status === 'completed') {
      try {
        structured = JSON.parse(text);
      } catch (e) {
        throw new AgentRunError(run.label, `no valid structured output: ${errorMessage(e)}`);
      }
    }
    this.control.events.push(new AgentFinished(run.label, (performance.now() - began) / 1000, 1, null, false));
    return { text, sessionId: threadId, costUsd: null, turns: 1, structured };
  }

  /** The thread's notifications into events; ends when the process goes. */
  private async pump(client: CodexClient): Promise<void> {
    for await (const notification of client.notifications) {
      const threadId = 'threadId' in notification.params ? notification.params.threadId : null;
      if (threadId === null || threadId !== this.threadId) continue;
      try {
        this.translator.handle(notification);
      } catch (error) {
        // a notification not shaped as the protocol says (another Codex version): shown, not fatal
        const detail = errorMessage(error);
        this.control.events.push(
          new AgentToolFailed(this.run.label, notification.method, `unreadable notification: ${detail}`, false),
        );
      }
      if (notification.method === 'turn/completed') this.completed.resolve(notification.params);
    }
    this.completed.reject(client.failureReason ?? (await client.closed));
  }

  private threadParams() {
    return {
      cwd: this.run.cwd,
      model: this.run.spec.model,
      sandbox: 'danger-full-access' as const, // the sandbox is the isolation
      approvalPolicy: 'never' as const,
      config: {
        features: { codex_hooks: false },
        // the repo's AGENTS.md is the scenario's to fold into the agent's .md, as for anthropic
        project_doc_max_bytes: 0,
      },
    };
  }
}

function textInput(text: string): UserInput {
  return { type: 'text', text, text_elements: [] };
}

/** Nested tables become dotted keys: `--config` takes one `key=value` (a TOML value; JSON spells it the same). */
function flatten(config: Readonly<Record<string, unknown>>, prefix = ''): [string, unknown][] {
  return Object.entries(config).flatMap(([key, value]): [string, unknown][] =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? flatten(value as Record<string, unknown>, `${prefix}${key}.`)
      : [[`${prefix}${key}`, value]],
  );
}
