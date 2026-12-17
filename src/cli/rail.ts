/**
 * The run's progress as a row of checkpoints — the stages the scenario marks for the run's last checkpoint
 * (`RunStarted.stages`, `NodeFinished.stages`) — over the status line, in place of its top rule: behind ✔ (⊘ passed
 * by), the current ◉ with its nodes ●◐○⊘ (more than `MOST_DOTS` of them: counted, `◉ код 6/18` — the current
 * one's place, else how many are done), ahead ○. The marks are the scenario's; where the step at hand is the rail
 * finds itself, from the step's id (`node_started`, and `node_finished`'s `goto` for the one the run goes to): its
 * place among all the stages' steps pinned right (`3/9`), and a step in no stage — a detour — shown by the current
 * stage (`↻ fix`). Stages too many for one row are wrapped on a few, every one named; more than `ROWS`, the row loses
 * the labels behind, then ahead, then the stage's nodes, then has the stages behind and ahead counted; too narrow for
 * that, the plain rule.
 */

import { END, type FlowEvent, type NodeMark, type Stage, type StageMark } from '../core/events.ts';
import { fit, paint, width, type Style } from './ansi.ts';

/** How much a row shows: which stages have their names, the current one's nodes, the connectors' least length. */
interface Look {
  labels: (stage: number) => boolean;
  dots: boolean;
  gap: number;
  spaced: boolean; // a space each side of a connector
}

type Mark = 'behind' | 'passed' | 'current' | 'ahead';

const STRETCH = 8; // a connector's most length: the row's rest is a rule
const ROWS = 4; // the most rows of a wrapped rail: more, and it loses names instead
const MOST_DOTS = 8; // the most nodes of the current stage drawn as dots: more, and they are counted (`6/18`)
const GLYPHS: Record<Mark, string> = { behind: '✔', passed: '⊘', current: '◉', ahead: '○' };
const STYLES: Record<Mark, Style[]> = {
  behind: ['green'],
  passed: ['dim'],
  current: ['bold', 'cyan'],
  ahead: ['gray'],
};
const MARKS: Record<StageMark, Mark> = {
  STAGE_MARK_UNSPECIFIED: 'ahead',
  STAGE_MARK_BEHIND: 'behind',
  STAGE_MARK_PASSED_BY: 'passed',
  STAGE_MARK_CURRENT: 'current',
  STAGE_MARK_AHEAD: 'ahead',
};

export class Rail {
  private stages: readonly Stage[] = [];
  private node: string | null = null; // the step at hand by its id; null: none (yet, or the run is over)

  event(e: FlowEvent): void {
    if (e.kind === 'run_started') this.set(e.stages);
    if (e.kind === 'node_started') this.node = e.node;
    if (e.kind === 'node_finished') this.set(e.stages, e.goto === END ? null : e.goto);
  }

  /** The stages to draw from now on (none: the plain rule), and the step at hand when it is known. */
  set(stages: readonly Stage[], node: string | null = this.node): void {
    this.stages = stages;
    this.node = node;
  }

  /** The step at hand's place among all the stages' steps (`at` from 1, 0: in none) of `total`, and the detour. */
  private get place(): { at: number; total: number; detour: string | null } {
    const line = this.stages.flatMap((stage) => stage.nodes.map((node) => node.id));
    const at = this.node === null ? 0 : line.indexOf(this.node) + 1;
    return { at, total: line.length, detour: this.node !== null && at === 0 ? this.node : null };
  }

  /** The current stage's index, -1: none. */
  private get current(): number {
    return this.stages.findIndex((stage) => stage.mark === 'STAGE_MARK_CURRENT');
  }

  /**
   * The rows, `columns` wide: every stage named on one row, else on a few (at most `ROWS`), else one row with fewer
   * names; none (the plain rule then) without stages or when even their glyphs don't fit.
   */
  render(columns: number, paused = false): string[] {
    if (!this.stages.length) return [];
    const { at, total } = this.place;
    const counter = at > 0 ? paint(` ${at}/${total}`, 'dim') : '';
    const [named, ...narrower] = this.looks();
    const full = named && this.row(named, columns, counter, paused);
    if (full) return [full];
    const wrapped = this.wrapped(columns, counter, paused);
    if (wrapped.length <= ROWS) return wrapped;
    for (const look of narrower) {
      const row = this.row(look, columns, counter, paused);
      if (row) return [row];
    }
    const folded = this.folded(columns, counter, paused);
    return folded === null ? [] : [folded];
  }

  /** The stages on one row as `look` shows them, connectors stretched to the width; null when it doesn't fit. */
  private row(look: Look, columns: number, counter: string, paused: boolean): string | null {
    const parts = this.stages.map((_, i) => this.stage(i, look, paused));
    const joins = parts.length - 1;
    const room = columns - width(counter);
    const bare = parts.reduce((n, part) => n + width(part), 0) + joins * (look.gap + (look.spaced ? 2 : 0));
    if (bare > room) return null;
    const length = look.gap + (joins ? Math.min(Math.floor((room - bare) / joins), STRETCH - look.gap) : 0);
    let row = parts[0] ?? '';
    for (let i = 1; i < parts.length; i++) row += this.connector(i - 1, length, look.spaced) + (parts[i] ?? '');
    return pinned(row, counter, columns);
  }

  /** Every stage named, the rows broken between stages (a row ends in the connector to the next one's first). */
  private wrapped(columns: number, counter: string, paused: boolean): string[] {
    const look: Look = { labels: () => true, dots: true, gap: 2, spaced: true };
    const rows: string[] = [];
    let row = '';
    this.stages.forEach((_, i) => {
      const piece =
        this.stage(i, look, paused) + (i < this.stages.length - 1 ? ` ${this.connector(i, look.gap, false)}` : '');
      if (row && width(row) + 1 + width(piece) > columns) {
        rows.push(fit(row, columns));
        row = piece;
      } else {
        row = row ? `${row} ${piece}` : piece;
      }
    });
    if (width(row) + width(counter) > columns) {
      rows.push(fit(row, columns));
      row = '';
    }
    rows.push(pinned(row, counter, columns));
    return rows;
  }

  /** The stages behind and ahead as counts around the current one: `✔×12 ━ ◉ code ┄ ○×9`. */
  private folded(columns: number, counter: string, paused: boolean): string | null {
    const current = this.current;
    const behind = Math.max(current, 0);
    const ahead = this.stages.length - current - 1;
    const parts = [
      ...(behind ? [`${paint(`✔×${behind}`, 'green')} ${paint('━', 'green')}`] : []),
      ...(current >= 0 ? [this.stage(current, { labels: () => true, dots: false, gap: 1, spaced: true }, paused)] : []),
      ...(ahead ? [`${paint('┄', 'gray')} ${paint(`○×${ahead}`, 'gray')}`] : []),
    ];
    const row = parts.join(' ');
    if (width(row) + width(counter) <= columns) return pinned(row, counter, columns);
    return width(row) <= columns ? row : null;
  }

  /** From all the names to the current one's alone, without its nodes, connectors unspaced. */
  private looks(): Look[] {
    const current = this.current;
    return [
      { labels: () => true, dots: true, gap: 3, spaced: true },
      { labels: (i) => i >= current, dots: true, gap: 3, spaced: true },
      { labels: (i) => i === current || i === current + 1, dots: true, gap: 2, spaced: true },
      { labels: (i) => i === current, dots: true, gap: 1, spaced: true },
      { labels: (i) => i === current, dots: false, gap: 1, spaced: false },
    ];
  }

  private mark(i: number): Mark {
    const stage = this.stages[i];
    return stage === undefined ? 'ahead' : MARKS[stage.mark];
  }

  private stage(i: number, look: Look, paused: boolean): string {
    const stage = this.stages[i];
    if (stage === undefined) return '';
    const mark = this.mark(i);
    const live: Style = paused ? 'yellow' : 'cyan';
    const glyph = GLYPHS[mark];
    const style: Style[] = mark === 'current' ? ['bold', live] : STYLES[mark];
    const label: Style[] = mark === 'behind' || mark === 'passed' ? ['dim'] : style;
    let text = paint(glyph, ...style);
    if (!look.labels(i)) return text;
    text += ` ${paint(stage.name, ...label)}`;
    if (mark === 'current') {
      if (look.dots && stage.nodes.length > 1)
        text += ` ${stage.nodes.length > MOST_DOTS ? counted(stage, live) : dots(stage, live)}`;
      const { detour } = this.place;
      if (detour !== null) text += paint(` ↻ ${detour}`, 'yellow');
    }
    return look.spaced ? text : ` ${text} `;
  }

  /** Between stage `i` and the next: solid up to the current stage, dotted ahead. */
  private connector(i: number, length: number, spaced: boolean): string {
    const current = this.current;
    const behind = current >= 0 && i < current;
    const line = behind ? paint('━'.repeat(length), 'green') : paint('┄'.repeat(length), 'gray');
    return spaced ? ` ${line} ` : line;
  }
}

const DOTS: Record<NodeMark, (live: Style) => string> = {
  NODE_MARK_UNSPECIFIED: () => paint('○', 'gray'),
  NODE_MARK_DONE: () => paint('●', 'green'),
  NODE_MARK_CURRENT: (live) => paint('◐', live),
  NODE_MARK_AHEAD: () => paint('○', 'gray'),
  NODE_MARK_SKIPPED: () => paint('⊘', 'dim'),
};

/** The current stage's nodes: done ●, at work ◐, ahead ○, passed by ⊘. */
function dots(stage: Stage, live: Style): string {
  return stage.nodes.map((node) => DOTS[node.mark](live)).join('');
}

/** The current stage's nodes counted, `k/n`: `k` the place of the one at work, else how many are done. */
function counted(stage: Stage, live: Style): string {
  const at = stage.nodes.findIndex((node) => node.mark === 'NODE_MARK_CURRENT') + 1;
  const done = stage.nodes.filter((node) => node.mark === 'NODE_MARK_DONE').length;
  return paint(`${at || done}/${stage.nodes.length}`, live);
}

/** The row, then a rule up to `counter` at the right edge. */
function pinned(row: string, counter: string, columns: number): string {
  const rest = columns - width(row) - width(counter);
  return row + (rest > 1 ? ` ${paint('─'.repeat(rest - 1), 'gray')}` : '') + counter;
}
