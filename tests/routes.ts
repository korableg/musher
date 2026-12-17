/**
 * Routes as the tests' in-process scenario (`fake_scenario.ts`) writes them — musher itself no longer routes: the
 * scenario does. Per node: one route for every outcome but `failed` (`skipped` too), or outcome → route. In code
 * `nodeRouting` builds them from a node id, `END` or one of the helpers:
 *
 * - `go(node, {then, reset})` — go there; `then` pushes a return address ("fix it and come back to me");
 * - `retry(node, {max, onLimit, then, reset})` — taken more than `max` times in a row → `onLimit` instead;
 *   a route without `max` (a pass) resets its node's counters;
 * - `back(node, {reset})` — return where a `then` pointed, else to `node`;
 * - `end(outcome)` — the run is over: `done` by default, or `rejected`, `aborted`…
 *
 * `reset: [nodes]` clears those nodes' counters, `reset: "all"` every counter and the return stack. `routeLine` words
 * a route as `describe` lists it.
 */

import { END } from '../src/core/events.ts';

export { END };
export type End = typeof END;

/** A route whose node ids are all `T`. */
export interface Route<T extends string = string> {
  readonly goto?: T | End;
  readonly return?: T;
  readonly then?: T;
  readonly reset?: readonly T[] | 'all';
  readonly max?: number;
  readonly onLimit?: T | End;
  readonly outcome?: string;
}

interface Pass<T extends string> {
  then?: T;
  reset?: readonly T[] | 'all';
}

interface Limited<T extends string> extends Pass<T> {
  max: number;
  onLimit: T | End;
}

/** Go to `target` at most `max` times in a row (since the last pass or reset), then to `onLimit`. */
export function retry<const T extends string = never>(target: T | End, opts: Limited<T>): Route<T> {
  return { goto: target, ...opts };
}

/** The run is over, with this outcome. */
export function end(outcome = 'done'): Route<never> {
  return { goto: END, outcome };
}

// --- the runtime form: what the walker follows ---------------------------------------------------------------------

export interface RouteSpec {
  goto: string | null;
  return: string | null;
  then: string | null;
  reset: string[] | 'all';
  max: number | null;
  onLimit: string | null;
  outcome: string | null;
}

export interface NodeRouting {
  default: RouteSpec | null; // every outcome but `failed`
  byOutcome: Record<string, RouteSpec>;
}

/** The routing of a node with no routes: every outcome unrouted. */
export const NO_ROUTES: NodeRouting = Object.freeze({ default: null, byOutcome: Object.freeze({}) });

export type Routing = Record<string, NodeRouting>;

function routeSpec(value: string | Route): RouteSpec {
  const route: Route = typeof value === 'string' ? { goto: value } : value;
  return {
    goto: route.goto ?? null,
    return: route.return ?? null,
    then: route.then ?? null,
    reset: route.reset === 'all' ? 'all' : [...(route.reset ?? [])],
    max: route.max ?? null,
    onLimit: route.onLimit ?? null,
    outcome: route.outcome ?? null,
  };
}

export function nodeRouting(value: string | Readonly<Record<string, string | Route | undefined>>): NodeRouting {
  if (typeof value === 'string') return { default: routeSpec(value), byOutcome: {} };
  const byOutcome: Record<string, RouteSpec> = {};
  for (const [outcome, route] of Object.entries(value)) if (route !== undefined) byOutcome[outcome] = routeSpec(route);
  return { default: null, byOutcome };
}

/** The route of an outcome; a node-wide target covers everything but `failed`. */
export function routeFor(routing: NodeRouting, outcome: string): RouteSpec | null {
  return routing.byOutcome[outcome] ?? (outcome === 'failed' ? null : routing.default);
}

/** A route as `describe` words it: `fix, then verify, max 2 → ask, reset all`, `back gate`, `end(aborted)`. */
function routeLine(r: RouteSpec): string {
  const parts = [r.return !== null ? `back ${r.return}` : (r.goto ?? '')];
  if (r.goto === END && r.outcome && r.outcome !== 'done') parts[0] = `end(${r.outcome})`;
  if (r.then) parts.push(`then ${r.then}`);
  if (r.max !== null) parts.push(`max ${r.max} → ${r.onLimit}`);
  if (r.reset === 'all') parts.push('reset all');
  else if (r.reset.length) parts.push(`reset ${r.reset.join(',')}`);
  return parts.join(', ');
}

/** A node's routes, a line each: `→ x` for a node-wide one, else `<outcome> → x`. */
export function routeLines(routing: NodeRouting): string[] {
  if (routing.default) return [`→ ${routeLine(routing.default)}`];
  return Object.entries(routing.byOutcome).map(([outcome, r]) => `${outcome} → ${routeLine(r)}`);
}
