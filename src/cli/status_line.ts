/**
 * What the bottom of the terminal says while agents work: a row per working agent (how long, its current tool call —
 * the home directory as `~`), then the status line — `dry-run` first for a dry run (in every state: never cut; the
 * view sets `dryRun`: `View.showDryRun`), where the run is (loop item, node, route limits), which agents work (each
 * with its model), the totals (elapsed, cost) pinned right; `⏸` for the spinner while the run is paused. Built from
 * engine events only (and the mode the view is told), so it knows nothing of any scenario.
 */

import type { FlowEvent, Limit, LoopPosition } from '../core/events.ts';
import { fit, paint, width } from './ansi.ts';
import { Rail } from './rail.ts';
import { dryRunBadge, duration, home, plural } from './text.ts';

const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const SEP = paint(' │ ', 'dim');
const SHOWN = 3; // agent names on the status line; more are counted

export class StatusLine {
  started = performance.now() / 1000;
  loop: LoopPosition | null = null;
  node: string | null = null; // the step at work, as the scenario labels it
  limits: readonly Limit[] = [];
  readonly agents = new Map<string, number>(); // agent → since
  readonly names = new Map<string, string>(); // agent → the agent's own name
  readonly models = new Map<string, string>(); // agent → "model · effort"
  readonly tools = new Map<string, string>(); // agent → its latest tool call
  cost = 0;
  costUnknown = false; // an agent whose provider reports no cost ran
  paused = false; // the developer paused the run
  dryRun = false; // a dry run (the view's, told the mode: `View.showDryRun`): the line says so first
  readonly rail = new Rail(); // the stages over the line

  event(e: FlowEvent, now = performance.now() / 1000): void {
    this.rail.event(e);
    switch (e.kind) {
      case 'run_started':
        this.paused = false;
        break;
      case 'paused':
        this.paused = true;
        break;
      case 'unpaused':
        this.paused = false;
        break;
      case 'node_started':
        this.node = e.label ?? e.node;
        break;
      case 'node_finished':
        this.limits = e.limits;
        break;
      case 'loop_progress':
        this.loop = { node: e.node, index: e.index, total: e.total, item: e.item };
        break;
      case 'agent_started':
        this.agents.set(e.agent, now);
        this.names.set(e.agent, e.name);
        break;
      case 'agent_model':
        this.models.set(e.agent, [e.model, e.effort].filter(Boolean).join(' · '));
        break;
      case 'agent_tool_call':
        this.tools.set(e.agent, `${e.tool} ${home(e.detail)}`.trim());
        break;
      case 'agent_finished':
        this.agents.delete(e.agent);
        this.names.delete(e.agent);
        this.models.delete(e.agent);
        this.tools.delete(e.agent);
        this.cost += e.cost_usd ?? 0;
        this.costUnknown ||= e.cost_usd === null;
        break;
      default:
        break;
    }
  }

  /** Nothing works now (a form is asked, the run stopped). */
  idle(): void {
    this.paused = false;
    this.agents.clear();
    this.names.clear();
    this.models.clear();
    this.tools.clear();
  }

  /**
   * The line, `columns` wide at most: a long one loses the end of where the run is, never the totals nor a dry run's
   * `dry-run` (the first segment); no spinner while a form waits (`asking`: ?) or the run is paused (⏸).
   */
  render(columns: number, now = performance.now() / 1000, asking = false): string {
    const spinner = asking
      ? paint('?', 'bold', 'yellow')
      : this.paused
        ? paint('⏸', 'bold', 'yellow')
        : paint(SPINNER[Math.floor(now * 8) % SPINNER.length] ?? '', 'cyan');
    const badge = this.dryRun ? dryRunBadge() : '';
    const segments = [badge, this.where(), this.working()].filter(Boolean);
    const spent = this.cost || this.costUnknown ? ` · $${this.cost.toFixed(2)}${this.costUnknown ? '+' : ''}` : '';
    const totals = paint(`⏱ ${duration(now - this.started)}${spent}`, 'dim');
    const right = SEP + totals;
    const left = fit(`${spinner} ${segments.join(SEP)}`, Math.max(columns - width(right), 10));
    return left + ' '.repeat(Math.max(columns - width(left) - width(right), 0)) + right;
  }

  /** What works now, a row each, the longest working first: agents with their current tool call. */
  rows(columns: number, now = performance.now() / 1000): string[] {
    const agents = [...this.agents].sort((a, b) => a[1] - b[1]);
    const name = Math.max(0, ...agents.map(([agent]) => agent.length));
    const rows = agents.map(([agent, since]) => {
      const tool = this.tools.get(agent);
      const parts = [paint(agent.padEnd(name), 'bold', 'magenta'), paint(duration(now - since).padStart(6), 'dim')];
      if (this.paused) parts.push(paint('⏸ пауза', 'yellow'));
      else if (tool) parts.push(`⏺ ${tool}`);
      return fit(`  ${parts.join('  ')}`, columns);
    });
    return rows;
  }

  /** The agents at work by their names (model), the longest working first: a few of them, then how many more. */
  private working(): string {
    const byName = new Map<string, string | undefined>(); // name → the model of its first agent
    for (const [agent] of [...this.agents].sort((a, b) => a[1] - b[1])) {
      const name = this.names.get(agent) ?? agent;
      if (!byName.has(name)) byName.set(name, this.models.get(agent)?.replace(/^claude-/, ''));
    }
    const names = [...byName];
    const shown = names.length > SHOWN + 1 ? names.slice(0, SHOWN) : names;
    const more = names.length - shown.length;
    const label = ([name, model]: [string, string | undefined]) =>
      paint(name, 'magenta') + (model ? paint(` (${model})`, 'magenta', 'dim') : '');
    return (
      shown.map(label).join(paint(', ', 'magenta')) +
      (more ? paint(` +${more} ${plural(more, 'агент', 'агента', 'агентов')}`, 'dim') : '')
    );
  }

  private where(): string {
    const parts: string[] = [];
    if (this.loop && this.loop.index <= this.loop.total) {
      parts.push(
        paint(`${this.loop.node} ${this.loop.index}/${this.loop.total}`, 'bold') +
          (this.loop.item ? ` ${this.loop.item}` : ''),
      );
    }
    if (this.node) parts.push(paint(this.node, 'bold', 'cyan'));
    for (const limit of this.limits) {
      parts.push(
        paint(
          `${limit.node}:${limit.outcome} ${limit.taken}/${limit.max}`,
          ...(limit.taken >= limit.max ? (['bold', 'yellow'] as const) : (['yellow'] as const)),
        ),
      );
    }
    return parts.join(' · ');
  }
}
