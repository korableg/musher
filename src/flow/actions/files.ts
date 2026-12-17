/** An agent that only checks leaves no files: what it added (untracked) is removed after its call. */

import { rmdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GitError, GitRepo } from '../../git/git.ts';
import type { NodeContext } from '../node.ts';

/**
 * `work` (an agent's call in `cwd`), then the files git lists as untracked that weren't before are removed, and the
 * directories this left empty (git lists files, not dirs: an emptied dir is taken for the agent's). Not a git
 * checkout: nothing to compare.
 */
export async function leavingNoFiles<T>(
  cwd: string,
  label: string,
  ctx: NodeContext,
  work: () => Promise<T>,
): Promise<T> {
  ctx.assertOwned();
  const before = await untracked(cwd);
  try {
    return await work();
  } finally {
    if (before !== null) {
      ctx.assertOwned();
      await removeNewFiles(cwd, before, label, ctx);
    }
  }
}

/** null: not a git checkout, nothing to compare. */
async function untracked(cwd: string): Promise<Set<string> | null> {
  try {
    return await new GitRepo(cwd).untracked();
  } catch (error) {
    if (error instanceof GitError) return null;
    throw error;
  }
}

async function removeNewFiles(cwd: string, before: Set<string>, label: string, ctx: NodeContext): Promise<void> {
  const left = [...((await untracked(cwd)) ?? [])].filter((path) => !before.has(path)).sort();
  ctx.assertOwned();
  for (const path of left) rmSync(join(cwd, path), { force: true });
  for (const path of left) {
    for (let dir = dirname(path); dir !== '.' && dir !== '/'; dir = dirname(dir)) {
      try {
        rmdirSync(join(cwd, dir)); // only when empty
      } catch {
        break;
      }
    }
  }
  if (left.length) {
    const shown = left.slice(0, 5).join(', ') + (left.length > 5 ? ` и ещё ${left.length - 5}` : '');
    ctx.say(`${label} оставил файлы, удалены: ${shown}`, { level: 'warning' });
  }
}
