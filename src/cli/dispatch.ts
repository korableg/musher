/**
 * The input line's side of the developer's talk with the run going on. What a typed message, Ctrl+S, Esc and Enter ask
 * of the engine — `message`, `skip`, `pause`, `unpause`: where a message goes is the engine's policy — with what it
 * refused printed (what it did comes back as events, into the log). And what the line shows, from the engine's events:
 * who works and who waits for a reply (`dialog_changed`), the pause (`paused`/`unpaused`), whom a message goes to —
 * Tab cycles the recipients, the current agent first (`Engine.recipients`) — and its keys, the whole list as parts in
 * priority order (`keys.ts`; a narrow rule drops them from the end: the main key first, then the one that leaves or
 * stops — Esc while typing, Ctrl+C while paused): Ctrl+S only while the step at work may be passed by
 * (`Engine.canSkip`, read again as the step changes); from what the view has, Ctrl+O last while idle (a worktree to
 * open) and Ctrl+V last while typing (the input attaches).
 */

import type { FlowEvent } from '../core/events.ts';
import type { Addressee, Engine } from '../engine/api.ts';
import { paint } from './ansi.ts';
import { editorKey, lineKeys } from './keys.ts';

/** What the input line asks of the engine. */
export type Commands = Pick<Engine, 'message' | 'skip' | 'pause' | 'unpause' | 'recipients' | 'canSkip'>;

/**
 * The input line's keys (parts, in priority order) and what stands before them: idle, the rule's lead — who waits, the
 * pause ('' while nobody waits); typing, the message's prompt.
 */
interface InputHint {
  prompt: string;
  keys: string[];
}

const THINKING = 'Ctrl+R — размышления';
const SKIPPING = 'Ctrl+S — пропуск шага';

export class Dispatcher {
  private running: readonly string[] = [];
  private waiting: readonly string[] = [];
  private held = false; // the run is paused
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly engine: Commands,
    private readonly print: (line: string) => void,
    readonly hasSupervisor = false,
  ) {}

  /** An engine event: who works and who waits, the pause, the step at work — the prompt and the keys follow. */
  event(e: FlowEvent): void {
    switch (e.kind) {
      case 'run_started':
        this.running = [];
        this.waiting = [];
        this.held = false;
        break;
      case 'dialog_changed':
        this.running = e.running;
        this.waiting = e.waiting;
        break;
      case 'paused':
        this.held = true;
        break;
      case 'unpaused':
        this.held = false;
        break;
      case 'node_started':
      case 'node_finished':
        break; // another step: whether it may be passed by
      default:
        return;
    }
    for (const listener of this.listeners) listener();
  }

  /** Called when who runs or waits changes, the pause, or the step at work. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  get paused(): boolean {
    return this.held;
  }

  /** Whether the step at work may be passed by now (the engine's answer, read each time). */
  get canSkip(): boolean {
    return this.engine.canSkip();
  }

  /** A message: to `to`, else where the engine sends it; a refusal is printed (an empty message's: nothing). */
  dispatch(text: string, to?: Addressee): void {
    const result = this.engine.message(text, to);
    if (result.kind === 'refused' && text.trim()) this.print(paint(`не отправлено: ${result.reason}`, 'yellow'));
  }

  /** Passes by the step at work; a refusal is printed. */
  skip(): void {
    const result = this.engine.skip();
    if ('refused' in result) this.print(paint(result.refused, 'yellow'));
  }

  pause(): void {
    const result = this.engine.pause();
    if ('refused' in result) this.print(paint(result.refused, 'yellow'));
  }

  unpause(): void {
    const result = this.engine.unpause();
    if ('refused' in result) this.print(paint(result.refused, 'yellow'));
  }

  /**
   * Whom Tab gives the message to after `to`, round the recipients. The first Tab (`to` none: the engine's choice) is
   * to the current agent — or, the message being its already (a reply), to the next one.
   */
  next(to: Addressee | undefined): Addressee | undefined {
    const all = this.addressees();
    if (!all.length) return to;
    const at = all.findIndex((a) => nameOf(a) === nameOf(to ?? this.chosen()));
    if (to === undefined) return all[at === 0 && all.length > 1 ? 1 : 0];
    return all[(at + 1) % all.length];
  }

  /**
   * The input line while idle: the rule's lead (who waits, the pause; '' while nobody waits) and its keys — Ctrl+O last
   * when there is a worktree to open (`editor`).
   */
  idle(editor = false): InputHint {
    const skip = this.canSkip ? [SKIPPING] : [];
    const worktree = editorKey(editor);
    if (this.held) {
      return {
        prompt: '⏸ пауза · ',
        keys: ['Enter — продолжить', 'Ctrl+C — остановить', 'Ctrl+T — написать', ...skip, THINKING, ...worktree],
      };
    }
    if (this.waiting.length) {
      return {
        prompt: `${this.waiting.join(', ')} ждёт ответа › `,
        keys: ['Ctrl+T — ответить', 'Enter — пусть продолжает', THINKING, ...skip, ...worktree],
      };
    }
    const agents = this.hasSupervisor ? 'агенту' : 'агентам';
    return { prompt: '', keys: [`Ctrl+T — написать ${agents}`, 'Esc — пауза', THINKING, ...skip, ...worktree] };
  }

  /**
   * The input line's prompt while a message to `to` (none: the engine's choice) is typed, and its keys: sending, then
   * the way out, then the rest — Ctrl+V last when the input attaches (`attaches`).
   */
  typing(to?: Addressee, attaches = false): InputHint {
    const all = this.addressees();
    const tab = all.length > 1 ? [`Tab — кому: ${all.map(nameOf).join(', ')}`] : [];
    const keys = (enter: string) => lineKeys(enter, ['Esc — отмена', ...tab], attaches);
    if (to === undefined && this.waiting.length) {
      return {
        prompt: `ответ ${this.waiting.join(', ')} › `,
        keys: keys('Enter — отправить (пусто — пусть продолжает)'),
      };
    }
    return { prompt: `${nameOf(to ?? this.chosen())} › `, keys: keys('Enter — отправить') };
  }

  /**
   * Whom a message can be given to: the agents at work, the current one first (the engine's order), then the
   * supervisor, then every agent at work (when several work).
   */
  private addressees(): Addressee[] {
    const agents = this.engine.recipients();
    const supervisor: Addressee[] = this.hasSupervisor ? ['supervisor'] : [];
    const everyone: Addressee[] = agents.length > 1 ? ['everyone'] : [];
    return [...agents.map((agent) => ({ agent })), ...supervisor, ...everyone];
  }

  /** Whom the engine gives a message without `to`: a waiting agent, the supervisor, the agents at work (or the one). */
  private chosen(): Addressee {
    const [current] = this.engine.recipients();
    if (this.waiting.length && current !== undefined) return { agent: current };
    if (this.hasSupervisor) return 'supervisor';
    return this.running.length === 1 && current !== undefined ? { agent: current } : 'everyone';
  }
}

/** An addressee as the input line names it. */
function nameOf(to: Addressee): string {
  if (to === 'supervisor') return 'supervisor';
  if (to === 'everyone') return 'всем';
  return to.agent;
}
