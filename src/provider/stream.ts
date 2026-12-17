/**
 * Raw API stream deltas → line-sized `AgentText` / `AgentThinking` events as the model writes them. A block longer
 * than `maxLines` is cut with a one-line note; `null` streams everything.
 */

import { AgentText, AgentThinking } from '../core/events.ts';

/** The part of a Messages API stream event the relay reads (`content_block_start | _delta | _stop`, others ignored). */
export interface StreamEvent {
  type: string;
  index?: number;
  content_block?: { type: string };
  delta?: object; // `{text}` or `{thinking}` for the blocks streamed
}

type Kind = 'text' | 'thinking';

interface Block {
  kind: Kind;
  buffer: string;
  lines: number;
  hidden: number;
  lastBlank: boolean;
}

/** How many lines of a streamed text/thinking block are shown by default. */
export const DEFAULT_BLOCK_LINES = 15;

/** The text on one line: every run of whitespace a single space. */
export function squash(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(' ');
}

export class BlockRelay {
  private readonly blocks = new Map<number, Block>();
  private streamed = false;

  constructor(
    private readonly agent: string,
    private readonly sink: (event: AgentText | AgentThinking) => void,
    private readonly maxLines: number | null,
  ) {}

  feed(event: StreamEvent): void {
    const index = event.index ?? -1;
    if (event.type === 'content_block_start') {
      const kind = event.content_block?.type;
      if (kind === 'text' || kind === 'thinking')
        this.blocks.set(index, { kind, buffer: '', lines: 0, hidden: 0, lastBlank: false });
    } else if (event.type === 'content_block_delta') {
      const block = this.blocks.get(index);
      if (block) this.push(block, piece(event.delta));
    } else if (event.type === 'content_block_stop') {
      const block = this.blocks.get(index);
      this.blocks.delete(index);
      if (block) this.flush(block);
    }
  }

  finish(): void {
    for (const block of this.blocks.values()) this.flush(block);
    this.blocks.clear();
  }

  /** Whether text/thinking was streamed since the last call — then the complete message must not repeat it. */
  takeStreamed(): boolean {
    const streamed = this.streamed;
    this.streamed = false;
    return streamed;
  }

  private push(block: Block, piece: string): void {
    if (piece) this.streamed = true;
    block.buffer += piece;
    for (let at = block.buffer.indexOf('\n'); at >= 0; at = block.buffer.indexOf('\n')) {
      const line = block.buffer.slice(0, at);
      block.buffer = block.buffer.slice(at + 1);
      this.emit(block, line);
    }
  }

  private flush(block: Block): void {
    if (block.buffer) {
      this.emit(block, block.buffer);
      block.buffer = '';
    }
    if (block.hidden) this.sink(this.event(block, `… ещё ${block.hidden} строк (-v — полностью)`));
  }

  private emit(block: Block, line: string): void {
    const blank = !line.trim();
    // no leading or repeated blank lines; none at all in thinking
    if (blank && (block.lines === 0 || block.kind === 'thinking' || block.lastBlank)) return;
    block.lastBlank = blank;
    block.lines += 1;
    if (this.maxLines !== null && block.lines > this.maxLines) {
      block.hidden += 1;
      return;
    }
    this.sink(this.event(block, line));
  }

  private event(block: Block, text: string): AgentText | AgentThinking {
    return block.kind === 'thinking' ? new AgentThinking(this.agent, text) : new AgentText(this.agent, text);
  }
}

function piece(delta: object | undefined): string {
  if (delta === undefined) return '';
  if ('text' in delta && typeof delta.text === 'string') return delta.text;
  if ('thinking' in delta && typeof delta.thinking === 'string') return delta.thinking;
  return '';
}
