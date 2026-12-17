import { AgentText, AgentThinking, AgentToolCall, AgentToolFailed, type AgentEvent } from '../../core/events.ts';
import { BlockRelay, DEFAULT_BLOCK_LINES, squash } from '../stream.ts';
import type { ServerNotification } from './codex_protocol/ServerNotification.ts';
import type { ThreadItem } from './codex_protocol/v2/index.ts';

/**
 * Codex notifications → musher's agent events, streamed line by line like the anthropic provider's; keeps the turn's
 * final answer and its error. Text and reasoning summaries come as deltas, cut into lines by `BlockRelay`; an item
 * that came without deltas is shown whole when it completes.
 */
export class EventTranslator {
  error: string | null = null;
  private readonly relay: BlockRelay;
  private readonly blocks = new Map<string, number>(); // item id → the relay's block index
  private readonly streamed = new Set<string>(); // items whose text came as deltas: the completed text must not repeat
  private final: string | null = null;
  private lastMessage = '';
  private pendingText: AgentText | null = null;
  private readonly finalTexts: AgentText[] = [];
  private readonly partialText = new Map<string, string>();

  constructor(
    private readonly agent: string,
    private readonly sink: (event: AgentEvent) => void,
    maxBlockLines: number | null = DEFAULT_BLOCK_LINES,
    private readonly scenarioPresentation = false,
    private readonly redact: (text: string) => string = (text) => text,
  ) {
    this.relay = new BlockRelay(agent, sink, maxBlockLines);
  }

  /** The answer: the message in the `final_answer` phase, else the last one. */
  get finalResponse(): string {
    return this.final ?? this.lastMessage;
  }

  handle(notification: ServerNotification): void {
    switch (notification.method) {
      case 'item/started':
        this.started(notification.params.item);
        break;
      case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta': {
        const { itemId, delta } = notification.params;
        if (this.scenarioPresentation && notification.method === 'item/agentMessage/delta') {
          this.partialText.set(itemId, (this.partialText.get(itemId) ?? '') + delta);
        } else {
          this.streamed.add(itemId);
          this.relay.feed({
            type: 'content_block_delta',
            index: this.block(itemId),
            delta: { text: delta },
          });
        }
        break;
      }
      case 'item/completed':
        this.completed(notification.params.item);
        break;
      case 'error':
        if (!notification.params.willRetry) this.error = notification.params.error.message;
        break;
      case 'turn/completed':
        if (notification.params.turn.status === 'failed')
          this.error ??= notification.params.turn.error?.message || 'turn failed';
        break;
    }
  }

  private started(item: ThreadItem): void {
    switch (item.type) {
      case 'agentMessage':
        if (this.scenarioPresentation) {
          this.flushText('human');
          break;
        }
        this.relay.feed({ type: 'content_block_start', index: this.block(item.id), content_block: { type: 'text' } });
        break;
      case 'reasoning':
        this.relay.feed({
          type: 'content_block_start',
          index: this.block(item.id),
          content_block: { type: 'thinking' },
        });
        break;
      case 'commandExecution':
        this.tool('Bash', item.command);
        break;
      case 'mcpToolCall':
        this.tool(`${item.server}.${item.tool}`, '');
        break;
    }
  }

  private completed(item: ThreadItem): void {
    switch (item.type) {
      case 'agentMessage':
        this.lastMessage = item.text;
        if (item.phase === 'final_answer') this.final = item.text;
        if (this.scenarioPresentation) {
          this.partialText.delete(item.id);
          this.flushText('human');
          if (!item.text.trim()) break;
          if (item.phase === 'final_answer') this.finalTexts.push(new AgentText(this.agent, item.text));
          else if (item.phase === 'commentary') this.sink(new AgentText(this.agent, item.text));
          else this.pendingText = new AgentText(this.agent, item.text);
        } else this.close(item.id, item.text.trim() ? new AgentText(this.agent, item.text) : null);
        break;
      case 'reasoning': {
        const summary = item.summary.join('\n');
        this.close(item.id, summary.trim() ? new AgentThinking(this.agent, summary) : null);
        break;
      }
      case 'commandExecution':
        if (item.status === 'failed' || item.status === 'declined') {
          const reason = squash(this.redact(item.aggregatedOutput ?? '')).slice(-200);
          this.sink(new AgentToolFailed(this.agent, 'Bash', reason, item.status === 'declined'));
        }
        break;
      case 'fileChange':
        this.tool('Edit', item.changes.map((change) => change.path).join(', '));
        if (item.status === 'failed' || item.status === 'declined') {
          const denied = item.status === 'declined';
          this.sink(new AgentToolFailed(this.agent, 'Edit', denied ? 'declined' : 'patch failed', denied));
        }
        break;
      case 'webSearch':
        this.tool('WebSearch', item.query);
        break;
    }
  }

  private block(itemId: string): number {
    let index = this.blocks.get(itemId);
    if (index === undefined) {
      index = this.blocks.size;
      this.blocks.set(itemId, index);
    }
    return index;
  }

  /** A streamed item flushes its last line; one that came without deltas is shown whole. */
  private close(itemId: string, whole: AgentText | AgentThinking | null): void {
    this.relay.feed({ type: 'content_block_stop', index: this.block(itemId) });
    if (!this.streamed.has(itemId) && whole !== null) this.sink(whole);
  }

  finish(answered: boolean): void {
    const audience = answered ? 'scenario' : 'human';
    for (const text of this.finalTexts.splice(0)) this.sink(new AgentText(text.agent, text.text, audience));
    this.flushText(answered && this.final === null ? 'scenario' : 'human');
    for (const text of this.partialText.values()) if (text.trim()) this.sink(new AgentText(this.agent, text));
    this.partialText.clear();
  }

  private flushText(audience: 'human' | 'scenario'): void {
    const text = this.pendingText;
    this.pendingText = null;
    if (text) this.sink(new AgentText(text.agent, text.text, audience));
  }

  private tool(tool: string, detail: string): void {
    this.flushText('human');
    this.sink(new AgentToolCall(this.agent, tool, squash(this.redact(detail)).slice(0, 160)));
  }
}
