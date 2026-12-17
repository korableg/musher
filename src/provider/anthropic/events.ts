import type { SDKAssistantMessage, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  AgentModel,
  AgentText,
  AgentThinking,
  AgentToolCall,
  AgentToolFailed,
  type AgentEvent,
} from '../../core/events.ts';
import { textOf } from '../../core/json.ts';
import { BlockRelay, squash } from '../stream.ts';

/** SDK plumbing for `outputFormat`, not the agent's work. */
const HIDDEN_TOOLS: ReadonlySet<string> = new Set(['StructuredOutput']);
/** Tool results the CLI produced because the call was not allowed, as opposed to the tool itself failing. */
const DENIAL_MARKERS = ["haven't granted", 'No such tool available', 'permission', 'denied', 'not allowed', 'blocked'];
const TOOL_INPUT_KEYS = ['file_path', 'command', 'pattern', 'path', 'url', 'skill', 'description'];

type Block = SDKAssistantMessage['message']['content'][number];
type UserContent = SDKUserMessage['message']['content'];

/** Translates one SDK stream, keeping assistant text as a fallback for an interrupted turn. */
export class ClaudeEvents {
  readonly texts: string[] = [];
  private readonly relay: BlockRelay;
  private readonly toolNames = new Map<string, string>();
  private readonly pendingText: AgentText[] = [];
  private model = '';

  constructor(
    private readonly agent: string,
    private readonly sink: (event: AgentEvent) => void,
    maxBlockLines: number | null,
    private readonly scenarioPresentation: boolean,
    private readonly redact: (text: string) => string,
    private readonly effort: string,
  ) {
    this.relay = new BlockRelay(agent, (event) => this.emit(event), maxBlockLines);
  }

  handle(message: SDKMessage): void {
    if (message.type === 'stream_event') {
      this.relay.feed(message.event);
    } else if (message.type === 'assistant') {
      const answered = message.message.model;
      if (message.parent_tool_use_id === null && answered !== this.model && !answered.startsWith('<')) {
        this.model = answered;
        this.sink(new AgentModel(this.agent, answered, this.effort));
      }
      this.blocks(message.message.content, this.relay.takeStreamed());
    } else if (message.type === 'user') {
      const content = message.message.content;
      const hiddenResult =
        Array.isArray(content) &&
        content.length > 0 &&
        content.every(
          (block) => block.type === 'tool_result' && HIDDEN_TOOLS.has(this.toolNames.get(block.tool_use_id) ?? ''),
        );
      if (!hiddenResult) this.flushText('human');
      this.failures(content);
    }
  }

  finish(answered: boolean): void {
    this.relay.finish();
    this.flushText(answered ? 'scenario' : 'human');
  }

  /** Tool calls always come from the complete message; text and thinking only when they were not streamed. */
  private blocks(content: readonly Block[], streamed: boolean): void {
    const label = this.agent;
    for (const block of content) {
      if (block.type === 'text' && block.text.trim()) {
        this.texts.push(block.text);
        if (!streamed) this.emit(new AgentText(label, block.text));
      } else if (block.type === 'thinking' && block.thinking.trim() && !streamed) {
        this.sink(new AgentThinking(label, block.thinking));
      } else if (block.type === 'tool_use') {
        this.toolNames.set(block.id, block.name);
        if (!HIDDEN_TOOLS.has(block.name)) {
          this.flushText('human');
          const detail = squash(this.redact(describeToolInput(block.input))).slice(0, 160);
          this.sink(new AgentToolCall(label, block.name, detail));
        }
      }
    }
  }

  private emit(event: AgentText | AgentThinking): void {
    if (event.kind === 'agent_text' && this.scenarioPresentation) this.pendingText.push(event);
    else this.sink(event);
  }

  private flushText(audience: 'human' | 'scenario'): void {
    for (const event of this.pendingText.splice(0)) this.sink(new AgentText(event.agent, event.text, audience));
  }

  private failures(content: UserContent): void {
    if (typeof content === 'string') return;
    for (const block of content) {
      if (block.type !== 'tool_result' || !block.is_error) continue;
      const tool = this.toolNames.get(block.tool_use_id) ?? '?';
      if (HIDDEN_TOOLS.has(tool)) continue;
      const reason = squash(this.redact(resultText(block.content)));
      const denied = DENIAL_MARKERS.some((marker) => reason.includes(marker));
      this.sink(new AgentToolFailed(this.agent, tool, reason.slice(0, 200), denied));
    }
  }
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) => (typeof part === 'object' && part !== null && 'text' in part ? String(part.text) : ''))
    .join(' ');
}

function describeToolInput(input: unknown): string {
  if (typeof input !== 'object' || input === null) return '';
  const fields = input as Record<string, unknown>;
  for (const key of TOOL_INPUT_KEYS) {
    const value = fields[key];
    if (value) return textOf(value);
  }
  return '';
}
