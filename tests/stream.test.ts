import { expect, test } from 'bun:test';
import { AgentText, AgentThinking } from '../src/core/events.ts';
import { BlockRelay, type StreamEvent } from '../src/provider/stream.ts';

const start = (index: number, kind: string): StreamEvent => ({
  type: 'content_block_start',
  index,
  content_block: { type: kind },
});
const delta = (index: number, kind: 'text' | 'thinking', piece: string): StreamEvent => ({
  type: 'content_block_delta',
  index,
  delta: { type: `${kind}_delta`, [kind]: piece },
});
const stop = (index: number): StreamEvent => ({ type: 'content_block_stop', index });

test('whole lines go out as they complete', () => {
  const events: (AgentText | AgentThinking)[] = [];
  const relay = new BlockRelay('a', (e) => events.push(e), null);
  relay.feed(start(0, 'thinking'));
  relay.feed(delta(0, 'thinking', 'first li'));
  expect(events).toEqual([]);
  relay.feed(delta(0, 'thinking', 'ne\nsecond'));
  expect(events).toEqual([new AgentThinking('a', 'first line')]);
  relay.feed(stop(0));
  expect(events.at(-1)).toEqual(new AgentThinking('a', 'second'));
  expect(relay.takeStreamed()).toBe(true);
  expect(relay.takeStreamed()).toBe(false);
});

test('a long block is cut; tool input is not streamed', () => {
  const events: (AgentText | AgentThinking)[] = [];
  const relay = new BlockRelay('a', (e) => events.push(e), 2);
  relay.feed(start(0, 'tool_use'));
  relay.feed({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{' } });
  relay.feed(stop(0));
  relay.feed(start(1, 'text'));
  relay.feed(delta(1, 'text', '\n1\n2\n3\n4'));
  relay.feed(stop(1));
  expect(events).toEqual([
    new AgentText('a', '1'),
    new AgentText('a', '2'),
    new AgentText('a', '… ещё 2 строк (-v — полностью)'),
  ]);
});
