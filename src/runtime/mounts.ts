/** Where a repo's state lives, for sandbox mounts. */

import { spawnSync } from 'node:child_process';

/** The repo's top level and the git dirs a commit writes to (a linked worktree keeps both outside it). */
export function gitLayout(cwd: string): { repo: string; gitDirs: string[] } {
  const done = spawnSync(
    'git',
    ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'],
    {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
  if (done.error !== undefined || done.status !== 0) return { repo: cwd, gitDirs: [] };
  const [top = cwd, ...dirs] = done.stdout.split('\n').slice(0, 3);
  return { repo: top, gitDirs: dirs.filter(Boolean) };
}
