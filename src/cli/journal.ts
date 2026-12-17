/**
 * The run's log as lines of text, from the engine's events: the step's label (else its id) in a left-aligned rule,
 * once until the step finishes (started again after a form's answer, it gets no second one);
 * agents' thinking (✻, grey italic; hidden while `thinking` is off), text and tool calls (the home directory as `~`),
 * how an agent finished (`готово  12s · 3 хода · $0.50`); an agent's name in front of its lines only where several
 * agents work at once in a node; a block longer than 15 lines folded unless verbose; the developer's messages as
 * delivered (`→ coder: …`, their attachments masked: `[image #1]`) and the supervisor's answers to them
 * (`← supervisor: …`), a message's lines after its first under its text; the pause. And a dry run's line (where its
 * agents' answers come from): the view's, when it is told the mode (`View.showDryRun`). Lines are never cut or
 * wrapped here: the terminal wraps them, and rewraps them when it is resized.
 */

import { masked, type FindAttachment } from '../core/attachments.ts';
import { END, type FlowEvent } from '../core/events.ts';
import { SOURCE as SUPERVISOR } from '../engine/supervisor.ts';
import { paint, rule, width, type Style } from './ansi.ts';
import { home, markdownLines, plural } from './text.ts';

const PALETTE: Style[] = ['cyan', 'magenta', 'green', 'yellow', 'blue', 'brightRed', 'brightCyan', 'brightMagenta'];
const FOLD = 15;
const RECENT = 5; // thinking lines kept per agent while hidden, shown when it's turned on

export class Journal {
  private readonly colors = new Map<string, Style>();
  private readonly running = new Set<string>();
  private crowd = false; // several agents have worked at once in this node: their lines carry their names
  private readonly recent = new Map<string, string[]>(); // agent → its latest thinking lines, while hidden
  private ruled: string | null = null; // the step whose rule is out, not finished since
  thinking: boolean;
  /** The engine's attachments, for their masks (none: tokens shown as they are). */
  find: FindAttachment | null = null;

  constructor(private readonly opts: { verbose?: boolean; columns?: () => number; thinking?: boolean } = {}) {
    this.thinking = opts.thinking ?? true;
  }

  /** Thinking shown from now on, or hidden; turned on, the working agents' latest thinking lines come first. */
  showThinking(on: boolean): string[] {
    this.thinking = on;
    if (!on) return [];
    const lines = [...this.recent].flatMap(([agent, recent]) =>
      this.line(agent, `✻ ${recent.join('\n')}`, 'dim', 'italic'),
    );
    this.recent.clear();
    return lines;
  }

  /** A dry run's line: where its agents' answers come from. */
  dryRunLine(): string {
    return paint('dry-run: агенты отвечают заготовками из musher.dry-run.yaml', 'yellow');
  }

  /** The lines an event adds to the log (none for most of the bookkeeping ones). */
  event(e: FlowEvent): string[] {
    switch (e.kind) {
      case 'node_started':
        this.crowd = false;
        if (e.node === this.ruled) return [];
        this.ruled = e.node;
        return [rule(e.label ?? e.node, this.columns())];
      case 'node_finished': {
        this.ruled = null;
        let where = e.outcome ? ` · ${e.outcome}` : '';
        where += e.goto && e.goto !== END ? ` → ${e.goto}` : '';
        return [paint(`${e.skipped ? '⊘' : '✓'} ${e.node}  ${e.seconds.toFixed(0)}s${where}`, 'dim')];
      }
      case 'agent_started':
        this.running.add(e.agent);
        this.crowd ||= this.running.size > 1;
        return [];
      case 'agent_thinking': {
        if (this.thinking) return this.line(e.agent, `✻ ${this.preview(e.text)}`, 'dim', 'italic');
        const recent = [...(this.recent.get(e.agent) ?? []), ...e.text.trim().split('\n')];
        this.recent.set(e.agent, recent.slice(-RECENT));
        return [];
      }
      case 'agent_text':
        return e.audience === 'scenario' ? [] : this.line(e.agent, this.preview(e.text));
      case 'agent_tool_call':
        return this.line(e.agent, `${paint(`⏺ ${e.tool}`, 'bold')} ${paint(home(e.detail), 'dim')}`);
      case 'agent_tool_failed':
        return this.line(
          e.agent,
          e.denied
            ? `${paint(`⊘ ${e.tool} отклонён:`, 'bold', 'red')} ${paint(e.reason, 'red')}`
            : `${paint(`✗ ${e.tool}:`, 'red')} ${paint(e.reason, 'dim', 'red')}`,
        );
      case 'agent_finished': {
        this.running.delete(e.agent);
        this.recent.delete(e.agent);
        const status = e.is_error ? paint('✗ ошибка', 'red') : paint('готово', 'green');
        const cost = e.cost_usd === null ? '$?' : `$${e.cost_usd.toFixed(2)}`;
        const turns = `${e.turns} ${plural(e.turns, 'ход', 'хода', 'ходов')}`;
        return this.line(e.agent, `${status}${paint(`  ${e.seconds.toFixed(0)}s · ${turns} · ${cost}`, 'dim')}`);
      }
      case 'command_started':
        return [`  ${paint(`${e.node}:`, 'bold')} ${paint(`$ ${e.command}${e.dry_run ? ' (dry-run)' : ''}`, 'dim')}`];
      case 'command_output':
        return e.text.split('\n').map((line) => `  ${e.stream === 'stderr' ? paint(line, 'red') : line}`);
      case 'info': {
        const lines = e.markdown ? markdownLines(e.text) : e.text.split('\n');
        const styles: Style[] = e.warning ? ['yellow'] : [];
        // the supervisor answers the developer: the counterpart of their `→ supervisor: …`
        if (e.source === SUPERVISOR) return hanging(paint(`← ${e.source}:`, 'bold', 'magenta'), lines, styles);
        return lines.map((line, i) => {
          const prefix = i === 0 ? `${paint(`${e.source}:`, 'bold')} ` : '';
          return `  ${prefix}${paint(line, ...styles)}`;
        });
      }
      case 'developer_message': {
        const to = `→ ${e.to.join(', ')}:`;
        if (!e.text) return [paint(`${to} продолжай задачу`, 'dim', 'magenta')];
        return hanging(paint(to, 'bold', 'magenta'), this.mask(e.text).split('\n'), ['bold', 'magenta']);
      }
      case 'paused':
        return [paint('⏸ пауза: агенты остановлены (продолжат в своей сессии), следующий шаг ждёт', 'bold', 'yellow')];
      case 'unpaused':
        return [paint('▶ продолжаем', 'dim')];
      default:
        return [];
    }
  }

  /** The text with its attachments' tokens masked (`[image #1]`, `[file: name]`). */
  mask(text: string): string {
    return this.find === null ? text : masked(text, this.find);
  }

  private line(agent: string, body: string, ...styles: Style[]): string[] {
    let head = '  ';
    if (this.crowd) {
      const color = this.colors.get(agent) ?? PALETTE[this.colors.size % PALETTE.length] ?? 'cyan';
      this.colors.set(agent, color);
      head += `${paint(agent, color)} `;
    }
    return body.split('\n').map((line) => head + paint(line, ...styles));
  }

  /** Whole messages (dry-run, non-streamed answers) get folded; `verbose` shows them whole. */
  private preview(text: string): string {
    const lines = text.trim().split('\n');
    if (this.opts.verbose || lines.length <= FOLD) return lines.join('\n');
    return `${lines.slice(0, FOLD).join('\n')}\n… (+${lines.length - FOLD} строк, -v — целиком)`;
  }

  private columns(): number {
    return this.opts.columns?.() ?? 80;
  }
}

/** `head` and the text's first line after it; its other lines under that one's start; each line painted on its own. */
function hanging(head: string, lines: readonly string[], styles: readonly Style[]): string[] {
  const indent = ' '.repeat(width(head) + 1);
  return lines.map((line, i) => `${i === 0 ? `${head} ` : indent}${paint(line, ...styles)}`);
}
