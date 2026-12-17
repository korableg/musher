/**
 * musher's own prompt of the supervisor, for a musher.yaml `supervisor:` without `prompt`: nunjucks over musher's
 * variables only (`message`, `node`, `running`, `activity`, `workspace`, `params`, `journal` — `supervisor.ts`). Strict
 * mode: an empty node, no agents, no workspace, no activity are guarded, never output as they are.
 */

export const SUPERVISOR_PROMPT = [
  'The developer wrote to you while the run goes on.',
  '',
  '## Message',
  '',
  '{{ message }}',
  '',
  '## Where the run is',
  '',
  "Step at work: {{ node or '—' }}. Agents working now: {{ running | join(', ') if running | length else 'none' }}.",
  '{% if workspace %}',
  'Worktree: {{ workspace.workdir }} (branch `{{ workspace.branch }}`, the change starts after {{ workspace.base_commit }}).',
  '{% endif %}',
  '',
  "## The run so far (musher's journal)",
  '',
  '{{ journal }}',
  '',
  "## The run's latest output",
  '',
  "{{ activity | join('\\n') if activity | length else '—' }}",
  '',
  'Decide what to do with the message: your reply to the developer, whether it is a remark for the rest of the run,',
  'and which of the agents working now must get an instruction.',
].join('\n');
