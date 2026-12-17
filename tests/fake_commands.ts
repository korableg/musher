/** The engine's commands as the input line calls them (`Dispatcher`): what it was asked, what it answers. */

import type { Commands } from '../src/cli/dispatch.ts';
import type { Addressee, MessageResult, PauseResult } from '../src/engine/api.ts';
import type { SkipResult } from '../src/engine/executor.ts';

export class FakeCommands implements Commands {
  readonly messages: [string, Addressee | undefined][] = [];
  readonly asked: string[] = []; // skip, pause, unpause — in order
  agents: string[] = []; // `recipients()`: the current one first
  answer: MessageResult = { kind: 'supervisor' };
  skips: SkipResult[] = [];
  pausing: PauseResult = { node: 'code' }; // what pause() and unpause() answer
  skippable = false; // `canSkip()`: the step at work may be passed by

  message(text: string, to?: Addressee): MessageResult {
    this.messages.push([text, to]);
    return this.answer;
  }

  skip(): SkipResult {
    this.asked.push('skip');
    return this.skips.shift() ?? { refused: 'сейчас нет шага, который можно пропустить' };
  }

  pause(): PauseResult {
    this.asked.push('pause');
    return this.pausing;
  }

  unpause(): PauseResult {
    this.asked.push('unpause');
    return this.pausing;
  }

  recipients(): string[] {
    return this.agents;
  }

  canSkip(): boolean {
    return this.skippable;
  }
}
