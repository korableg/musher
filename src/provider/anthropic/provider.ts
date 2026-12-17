/**
 * Claude agents through the Claude Agent SDK: one `start()` is one CLI process (`sbx exec -i … claude`) running one
 * prompt to its result. Dialogs with the developer are turns of their own above the provider (`interventions.ts`): a
 * `start()` with `resume` and no `output` — the answer schema is a process-wide flag, so the dialog can't share the
 * working process — and then another one, with the schema, that goes back to the task.
 *
 * Nothing comes from the user's Claude Code setup: no settings files, CLAUDE.md, hooks, plugins or MCP servers. The
 * session gets musher's instructions appended to Claude Code's system prompt and the plugins musher.yaml names.
 * Claude Code's own sandbox and permission prompts are off: the sandbox is the isolation.
 *
 * The developer's images (`AgentRun.attachments`) go into the user message as image blocks after its text (base64);
 * a file that can't be read by then is left out — the text names it anyway.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  query as sdkQuery,
  type Options,
  type SDKControlGetContextUsageResponse,
  type SDKMessage,
  type SDKResultMessage,
  type SDKSystemMessage,
  type SDKUserMessage,
  type SpawnedProcess,
  type SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
import type { Effort, ProvidersSettings } from '../../config/model.ts';
import type { Attachment } from '../../core/attachments.ts';
import { AgentFinished, AgentStarted } from '../../core/events.ts';
import type { ProcessLog } from '../../core/process_log.ts';
import { observeProcess, type ProcessTermination } from '../../core/process.ts';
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
import { DRAIN_SECONDS, TurnControl, turnLog, type TurnProcess } from '../turn.ts';
import { ClaudeEvents } from './events.ts';
import { resolvePlugins } from './plugins.ts';

type AnthropicOptions = ProvidersSettings['anthropic'];

/** What the provider needs of the SDK's `query()` (tests pass a fake). */
export interface ClaudeQuery extends AsyncIterable<SDKMessage> {
  getContextUsage(options: { detail: 'summary' }): Promise<Pick<SDKControlGetContextUsageResponse, 'skills'>>;
  interrupt(): Promise<unknown>;
  close(): void;
}
export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => ClaudeQuery;

interface AnthropicProviderOptions extends ProviderOptions {
  query?: QueryFn;
  installedPlugins?: string; // Claude Code's plugin registry (tests)
  drain?: number; // seconds an interrupted turn gets to wind down (tests)
}

/** Settings of every session: the sandbox is the isolation; nothing of the session outlives it. */
const SETTINGS = { sandbox: { enabled: false }, autoMemoryEnabled: false, autoDreamEnabled: false };
/** `--tools` alone did not stop a Read-only agent from calling Bash in SDK mode: the rest is denied explicitly. */
const GATED_TOOLS: readonly string[] = [
  'Bash',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Agent',
  'Task',
  'WebFetch',
  'WebSearch',
];

const EFFORT: Record<Effort, NonNullable<Options['effort']>> = {
  minimal: 'low', // musher's scale → the SDK's
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

export class AnthropicProvider implements AgentProvider {
  /** The plugin dirs on the host: the sandbox gets them read-only at the same path. */
  readonly pluginDirs: readonly string[];
  readonly logPath: string | null;
  readonly redact: (text: string) => string;
  readonly maxBlockLines: number | null;
  readonly query: QueryFn;
  readonly drain: number;
  readonly runId: string | null;

  constructor(config: AnthropicOptions, opts: AnthropicProviderOptions = {}) {
    this.pluginDirs = resolvePlugins(config.plugins, opts.installedPlugins);
    this.logPath = opts.logPath ?? null;
    this.redact = opts.redact ?? ((text) => text);
    this.maxBlockLines = opts.maxBlockLines === undefined ? DEFAULT_BLOCK_LINES : opts.maxBlockLines;
    this.query = opts.query ?? sdkQuery;
    this.drain = opts.drain ?? DRAIN_SECONDS;
    this.runId = opts.runId ?? null;
  }

  start(run: AgentRun): AgentSession {
    const control = new TurnControl(run, this);
    return control.start(new ClaudeTurn(this, run, control));
  }

  /** The SDK options of one call: `abort` stops its process. */
  options(
    run: AgentRun,
    launch: Launch,
    abort: AbortController,
    log = turnLog(run, this),
    termination: ProcessTermination = {},
  ): Options {
    const spec = run.spec;
    const tools = [...spec.tools];
    if (run.skillPlugin && !tools.includes('Skill')) tools.push('Skill');
    const plugins = [...this.pluginDirs, ...(run.skillPlugin ? [run.skillPlugin] : [])];
    return {
      pathToClaudeCodeExecutable: 'claude', // not a .js: the SDK runs it as a native binary — in the sandbox
      spawnClaudeCodeProcess: (o) => this.spawn(launch, o, log, termination),
      env: environment(launch), // replaces the child's environment: the sbx client's, plus what it passes in by name
      abortController: abort,
      cwd: run.cwd,
      model: spec.model,
      ...(spec.effort !== null && { effort: EFFORT[spec.effort] }),
      systemPrompt: { type: 'preset', preset: 'claude_code', append: run.instructions },
      settingSources: [], // none of the user's settings, CLAUDE.md files, hooks or plugins
      settings: SETTINGS,
      permissionMode: 'bypassPermissions', // the sandbox is the isolation: nobody to ask mid-run
      allowDangerouslySkipPermissions: true,
      plugins: plugins.map((path) => ({ type: 'local' as const, path })),
      ...(spec.tools.length > 0 && { tools }),
      allowedTools: tools,
      disallowedTools: GATED_TOOLS.filter((tool) => !tools.includes(tool)).sort(),
      strictMcpConfig: true, // like Claude Code subagents: only the tools the agent lists, no MCP servers of the user's
      ...(run.resume !== null && { resume: run.resume }),
      ...(run.output !== null && { outputFormat: { type: 'json_schema' as const, schema: run.output.json } }),
      includePartialMessages: true, // token deltas → live text/thinking in the log
      thinking: { type: 'adaptive', display: 'summarized' }, // the model's reasoning shown, not just its tool calls
    };
  }

  /** The CLI in the run's sandbox; its stderr (hook noise, warnings) goes to the log file, not the terminal. */
  private spawn(launch: Launch, o: SpawnOptions, log: ProcessLog, termination: ProcessTermination): SpawnedProcess {
    const [command, ...args] = launch.argv(['claude', ...o.args]);
    if (command === undefined) throw new Error('the launch gave an empty command');
    let child;
    try {
      child = spawn(command, args, {
        cwd: o.cwd,
        env: { ...o.env, ...launch.env },
        signal: o.signal,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      if (error instanceof Error) termination.spawnError = (error as NodeJS.ErrnoException).code;
      throw error;
    }
    observeProcess(child, termination);
    createInterface({ input: child.stderr }).on('line', (line) => log.stderr(line));
    return child;
  }
}

/** The sbx client's environment: the host's (its secrets among them), plus the launch's own variables. */
function environment(launch: Launch): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  return { ...env, ...launch.env };
}

async function verifySharedSkills(query: ClaudeQuery, init: SDKSystemMessage, plugin: string, ids: readonly string[]) {
  if (!init.plugins?.some((p) => p.name === 'musher-shared' && p.path === plugin))
    throw new Error(`Claude did not load the shared skill plugin at ${plugin}`);
  const missing = ids.filter((id) => !init.skills?.some((name) => name === id || name === `musher-shared:${id}`));
  if (missing.length === 0) return;

  // system/init lists user-invocable skills. Claude's local context summary also lists skills only the model can invoke.
  const { skills } = await query.getContextUsage({ detail: 'summary' });
  for (const id of missing) {
    const path = join(plugin, 'skills', id, 'SKILL.md');
    if (
      !skills?.skillFrontmatter.some(
        (skill) =>
          skill.name === `musher-shared:${id}` && skill.source === 'plugin' && 'path' in skill && skill.path === path,
      )
    )
      throw new Error(`Claude did not discover shared skill ${id} in its local plugin`);
  }
}

/** One CLI process, one prompt. */
class ClaudeTurn implements TurnProcess {
  readonly interruptMethod = 'Query.interrupt()';
  private session: string | null;
  private query: ClaudeQuery | null = null;
  private readonly abort = new AbortController();
  private endInput: () => void = () => undefined;
  private translator: ClaudeEvents | null = null;

  constructor(
    private readonly provider: AnthropicProvider,
    private readonly run: AgentRun,
    private readonly control: TurnControl,
  ) {
    this.session = run.resume;
  }

  async interrupt(): Promise<void> {
    await this.query?.interrupt();
  }

  close(force: boolean): void {
    this.endInput();
    this.translator?.finish(false);
    if (force) this.abort.abort();
    this.query?.close();
  }

  async work(): Promise<AgentResult> {
    const { run, provider, control } = this;
    const { launch, label } = run;
    if (launch === null) throw new AgentRunError(label, 'no container: agents run only through the router, in sbx');
    const started = performance.now();
    const options = provider.options(run, launch, this.abort, control.log, control.termination);
    const ended = new Promise<void>((resolve) => (this.endInput = resolve));
    const query = provider.query({ prompt: input(run.prompt, ended, run.attachments ?? []), options });
    this.query = query;
    control.log.phase = 'work';
    control.events.push(new AgentStarted(label, run.spec.name));
    const translator = new ClaudeEvents(
      label,
      (event) => control.events.push(event),
      provider.maxBlockLines,
      Boolean(run.scenarioPresentation && run.output !== null),
      provider.redact,
      String(options.effort ?? ''),
    );
    this.translator = translator;
    let result: SDKResultMessage | null = null;
    for await (const message of query) {
      if ('session_id' in message && typeof message.session_id === 'string' && message.session_id) {
        this.session = message.session_id;
        control.sessionId.resolve(message.session_id);
      }
      if (message.type === 'system' && message.subtype === 'init' && run.skillPlugin)
        await verifySharedSkills(query, message, run.skillPlugin, run.spec.skills ?? []);
      if (message.type === 'result') {
        result = message;
        translator.finish(
          message.subtype === 'success' &&
            !message.is_error &&
            message.structured_output != null &&
            !control.interrupted &&
            !run.signal.aborted,
        );
        this.endInput(); // the turn is over: stdin closes, the CLI exits
      } else translator.handle(message);
    }
    if (result === null)
      throw new AgentRunError(
        label,
        control.interrupted ? 'interrupted before the turn ended' : 'session ended without a result',
      );
    return this.finished(result, translator.texts, started);
  }

  /** The turn's result message as the call's result (`AgentFinished` said), or why the call failed. */
  private finished(result: SDKResultMessage, texts: readonly string[], started: number): AgentResult {
    const { run } = this;
    const label = run.label;
    // an interrupted turn ends on an error result: that's no failure
    const failed = result.is_error && !this.control.interrupted;
    this.control.events.push(
      new AgentFinished(label, (performance.now() - started) / 1000, result.num_turns, result.total_cost_usd, failed),
    );
    if (failed) {
      const detail = result.subtype === 'success' ? result.result : result.errors.join('; ');
      throw new AgentRunError(label, `${result.subtype}: ${detail}`);
    }
    const structured = result.subtype === 'success' ? (result.structured_output ?? null) : null;
    if (run.output !== null && structured === null && !this.control.interrupted)
      throw new AgentRunError(label, 'no structured output returned');
    return {
      text: (result.subtype === 'success' ? result.result : '') || texts.join('\n'),
      sessionId: this.session,
      costUsd: result.total_cost_usd, // one prompt per process: its only result's running total is the call's
      turns: result.num_turns,
      structured,
    };
  }
}

type UserContent = SDKUserMessage['message']['content'];

/**
 * The prompt as streaming input (what `interrupt()` needs); open until the turn is over, then stdin closes. With
 * images, the content is the text and an image block for each.
 */
async function* input(
  prompt: string,
  ended: Promise<void>,
  attachments: readonly Attachment[],
): AsyncGenerator<SDKUserMessage> {
  const images = attachments.flatMap(imageBlock);
  const content: UserContent = images.length ? [{ type: 'text', text: prompt }, ...images] : prompt;
  yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };
  await ended;
}

/** The image types an image block takes. */
const MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
type MediaType = (typeof MEDIA_TYPES)[number];

/** An image attachment as an image block; none for a file, or an image that can't be read now. */
function imageBlock(attachment: Attachment): Exclude<UserContent, string>[number][] {
  const media = MEDIA_TYPES.find((type) => type === attachment.mime);
  if (attachment.kind !== 'image' || media === undefined) return [];
  try {
    const data = readFileSync(attachment.path).toString('base64');
    return [{ type: 'image', source: { type: 'base64', media_type: media satisfies MediaType, data } }];
  } catch {
    return [];
  }
}
