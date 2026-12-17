/**
 * The run's status as one snapshot — what any client shows of a run at a glance (a terminal's title, a desktop's
 * list): working, paused by the developer, waiting for the developer, done (its work finished, or stopped by the
 * developer), failed or interrupted; a dry run or a live one (from the start, when the tracker is told); the node, the
 * loop's item, the agents at work and their current tool call, the form waiting for an answer. Plain data built from
 * the engine's events only (already redacted), so it knows nothing of any scenario and nothing of who shows it or how.
 */

import type { Ending, FlowEvent, LoopPosition } from '../core/events.ts';

export type RunState = 'working' | 'paused' | 'waiting' | 'done' | 'failed' | 'interrupted';

export interface AgentStatus {
  label: string; // the call in the log (often its node)
  name: string; // the agent's own (`Agent.name`)
  model: string; // "model · effort", or ""
  since: number; // epoch ms
  tool: string; // its latest tool call, or ""
}

export interface StatusSnapshot {
  run: string | null;
  flow: string | null;
  request: string;
  key: string | null; // the ticket, once known
  state: RunState;
  dry_run: boolean; // a dry run (`--dry-run`: canned agents): as the tracker is made, then as `run_started` says
  node: string | null;
  loop: LoopPosition | null;
  agents: AgentStatus[];
  question: string | null; // the form's title while waiting
  ending: Ending | null; // done: its work finished (`done`), or stopped by the developer at `node` (`stopped`)
  error: string | null; // failed
  started: number; // epoch ms of this start/resume
  updated: number;
}

/** The kinds of change a client may want: everything, or only what moves a title (not each tool call). */
export type Change = 'state' | 'node' | 'agents' | 'tool';

/** What a tracker is made with besides the run's request. */
export interface StatusTrackerOptions {
  /** The run's key (its ticket) by the run's id; default: none. */
  keyOf?: (run: string) => string | null;
  /** The clock, epoch ms; default `Date.now`. */
  now?: () => number;
  /** A dry run from the start: the mode known before any event, the engine's (`settings.dryRun`); default false. */
  dryRun?: boolean;
}

export class StatusTracker {
  private status: StatusSnapshot;
  private readonly keyOf: (run: string) => string | null;
  private readonly now: () => number;

  constructor(request: string, opts: StatusTrackerOptions = {}) {
    this.keyOf = opts.keyOf ?? (() => null);
    this.now = opts.now ?? Date.now;
    const at = this.now();
    this.status = {
      run: null,
      flow: null,
      request,
      key: null,
      state: 'working',
      dry_run: opts.dryRun ?? false,
      node: null,
      loop: null,
      agents: [],
      question: null,
      ending: null,
      error: null,
      started: at,
      updated: at,
    };
  }

  get current(): StatusSnapshot {
    return this.status;
  }

  /** The new snapshot and what changed, or null when the event changes nothing of it. */
  apply(e: FlowEvent): { status: StatusSnapshot; change: Change } | null {
    const s = this.status;
    switch (e.kind) {
      case 'run_started':
        return this.next('state', {
          run: e.run,
          flow: e.flow,
          key: this.keyOf(e.run),
          state: 'working',
          dry_run: e.dry_run,
          question: null,
          ending: null,
          error: null,
          started: this.now(),
        });
      case 'node_started':
        return this.next('node', { node: e.node, key: s.run ? this.keyOf(s.run) : s.key });
      case 'loop_progress':
        return this.next('node', {
          loop: e.index <= e.total ? { node: e.node, index: e.index, total: e.total, item: e.item } : null,
        });
      case 'agent_started':
        return this.next('agents', {
          agents: [
            ...s.agents.filter((a) => a.label !== e.agent),
            { label: e.agent, name: e.name, model: '', since: this.now(), tool: '' },
          ],
        });
      case 'agent_model':
        return this.next('agents', {
          agents: s.agents.map((a) =>
            a.label === e.agent ? { ...a, model: [e.model, e.effort].filter(Boolean).join(' · ') } : a,
          ),
        });
      case 'agent_tool_call':
        if (!s.agents.some((a) => a.label === e.agent)) return null;
        return this.next('tool', {
          agents: s.agents.map((a) => (a.label === e.agent ? { ...a, tool: `${e.tool} ${e.detail}`.trim() } : a)),
        });
      case 'agent_finished':
        return this.next('agents', { agents: s.agents.filter((a) => a.label !== e.agent) });
      case 'paused':
        return this.next('state', { state: 'paused' });
      case 'unpaused':
        return this.next('state', { state: 'working' });
      case 'waiting':
        return this.next('state', { state: 'waiting', node: e.node, question: e.form.title, agents: [] });
      case 'done':
        return this.next('state', { state: 'done', ending: e.ending, node: e.node, question: null, agents: [] });
      case 'failed':
        return this.next('state', { state: 'failed', node: e.node, error: e.error, question: null, agents: [] });
      case 'interrupted':
        return this.next('state', { state: 'interrupted', node: e.node, question: null, agents: [] });
      default:
        return null;
    }
  }

  private next(change: Change, patch: Partial<StatusSnapshot>): { status: StatusSnapshot; change: Change } {
    this.status = { ...this.status, ...patch, updated: this.now() };
    return { status: this.status, change };
  }
}
