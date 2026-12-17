/** The stages a scenario sends with a checkpoint (`View.stages`), built the way the rail's tests need them. */

import type { NodeMark, Stage, StageMark } from '../src/core/events.ts';

interface StageSpec {
  name: string;
  nodes: string[];
}

/**
 * The run at `node`: the stages before its own behind (`✔` — `behind` names those a step of which ran, the rest
 * `⊘`), its own current with the steps before `node` done (`skipped` ones ⊘), the rest ahead. A step in no stage marks
 * none current: give the marks of the step it left (`node` then the staged one, the rail told the detour separately).
 */
export function stagesAt(
  stages: readonly StageSpec[],
  node: string,
  opts: { behind?: readonly string[]; skipped?: readonly string[] } = {},
): Stage[] {
  const { behind = [], skipped = [] } = opts;
  const current = stages.findIndex((stage) => stage.nodes.includes(node));
  const index = stages[current]?.nodes.indexOf(node) ?? -1;
  const mark = (i: number, name: string): StageMark => {
    if (i < current) return behind.includes(name) ? 'STAGE_MARK_BEHIND' : 'STAGE_MARK_PASSED_BY';
    return i === current ? 'STAGE_MARK_CURRENT' : 'STAGE_MARK_AHEAD';
  };
  const dot = (i: number, j: number, id: string): NodeMark => {
    if (i < current) return 'NODE_MARK_DONE';
    if (i > current) return 'NODE_MARK_AHEAD';
    if (skipped.includes(id)) return 'NODE_MARK_SKIPPED';
    if (j < index) return 'NODE_MARK_DONE';
    return j === index ? 'NODE_MARK_CURRENT' : 'NODE_MARK_AHEAD';
  };
  return stages.map((stage, i) => ({
    name: stage.name,
    mark: mark(i, stage.name),
    nodes: stage.nodes.map((id, j) => ({ id, mark: dot(i, j, id) })),
  }));
}
