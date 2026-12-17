/**
 * Where an outcome leads, for the tests' in-process scenario (`fake_scenario.ts`): the route, its counters and the
 * return stack. Pure; the fake keeps the cursor it returns in its checkpoint's data.
 *
 * - a route with `max` counts how many times it was taken since the last reset; one more than `max` goes to `onLimit`
 *   (the counter stays: the next time is over the limit too);
 * - a route without `max` (a pass) starts its node's counters over — but `skipped` resets nothing;
 * - `return` pops the address a `then` pushed, else goes to its own target;
 * - `reset: [nodes]` clears those nodes' counters, `reset: "all"` every counter and the stack;
 * - `then` is pushed unless the route was limited or it is already on top;
 * - `restart` (a loop's next item) starts every counter and the stack over before the route is followed;
 * - `failed` without a route (or any outcome without one) is `unrouted`: the run stops there.
 */

import type { Limit } from '../src/core/events.ts';
import { END, routeFor, type Routing } from './routes.ts';

export interface Cursor {
  node: string; // the node to run next, or `end`
  counters: Record<string, number>; // `<node>><outcome>` → times a route with `max` was taken since its reset
  stack: string[]; // return addresses pushed by `then`, popped by `return`
}

type Step =
  | { kind: 'goto'; target: string; cursor: Cursor; limits: Limit[] }
  | { kind: 'end'; outcome: string; cursor: Cursor; limits: Limit[] }
  | { kind: 'unrouted'; node: string; outcome: string };

export function next(
  routing: Routing,
  cursor: Cursor,
  node: string,
  outcome: string,
  opts: { restart?: boolean } = {},
): Step {
  const routes = routing[node];
  const route = routes ? routeFor(routes, outcome) : null;
  if (route === null) return { kind: 'unrouted', node, outcome };

  let counters: Record<string, number> = opts.restart ? {} : { ...cursor.counters };
  let stack: string[] = opts.restart ? [] : [...cursor.stack];
  const key = `${node}>${outcome}`;
  let limited = false;
  if (route.max !== null) {
    counters[key] = (counters[key] ?? 0) + 1;
    limited = (counters[key] ?? 0) > route.max;
  } else if (outcome !== 'skipped') {
    counters = withoutNodes(counters, [node]);
  }

  let target: string | null;
  if (limited) target = route.onLimit;
  else if (route.return !== null) target = stack.pop() ?? route.return;
  else target = route.goto;

  if (route.reset === 'all') {
    counters = {};
    stack = [];
  } else if (route.reset.length) {
    counters = withoutNodes(counters, route.reset);
  }
  if (route.then !== null && !limited && stack.at(-1) !== route.then) stack.push(route.then);

  if (target === null) throw new Error(`${node}>${outcome}: a route without a target`);
  const limits = limitsOf(routing, counters);
  if (target === END)
    return { kind: 'end', outcome: route.outcome ?? 'done', cursor: { node: END, counters, stack }, limits };
  return { kind: 'goto', target, cursor: { node: target, counters, stack }, limits };
}

/** Every limited route taken since its reset, with its limit: how close the run is to `onLimit`. */
export function limitsOf(routing: Routing, counters: Readonly<Record<string, number>>): Limit[] {
  const limits: Limit[] = [];
  for (const [key, taken] of Object.entries(counters)) {
    const [node, outcome] = splitKey(key);
    const routes = routing[node];
    const route = routes ? (routes.byOutcome[outcome] ?? null) : null;
    if (route !== null && route.max !== null && taken) limits.push({ node, outcome, taken, max: route.max });
  }
  return limits;
}

function withoutNodes(counters: Record<string, number>, nodes: readonly string[]): Record<string, number> {
  return Object.fromEntries(Object.entries(counters).filter(([key]) => !nodes.includes(splitKey(key)[0] ?? '')));
}

function splitKey(key: string): [string, string] {
  const at = key.indexOf('>');
  return at < 0 ? [key, ''] : [key.slice(0, at), key.slice(at + 1)];
}
