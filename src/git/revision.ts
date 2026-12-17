/**
 * The revision of a worktree: the tree hash of everything in it as `git add -A` would stage it — untracked files
 * included, ignored ones not, deleted ones gone — without touching the real index: the staging goes into a temporary
 * `GIT_INDEX_FILE`, seeded with a copy of the real index (its stat cache keeps big repos fast; the result is the same
 * as from an empty one, except that tracked files matching .gitignore stay in the tree, as a commit would keep them).
 *
 * Results are stamped with it: a check made on one revision is stale once the code differs, the developer's own
 * edits on a pause included. Not a git repo → "".
 */

import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { git, GitError, gitSync } from './git.ts';

export async function revision(cwd: string): Promise<string> {
  if (!existsSync(cwd)) return '';
  const index = await git(cwd, ['rev-parse', '--git-path', 'index']);
  if (index.code !== 0) return '';
  const temp = tempIndex(cwd, index.stdout.trim());
  try {
    const env = { GIT_INDEX_FILE: temp.file };
    const added = await git(cwd, ['add', '-A', '--', '.'], env);
    if (added.code !== 0) throw new GitError(`git add -A: ${added.stderr.trim()}`);
    const tree = await git(cwd, ['write-tree'], env);
    if (tree.code !== 0) throw new GitError(`git write-tree: ${tree.stderr.trim()}`);
    return tree.stdout.trim();
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
}

/** The same, blocking: `WriteContext.revision` is read synchronously. */
export function revisionSync(cwd: string): string {
  if (!existsSync(cwd)) return '';
  const index = gitSync(cwd, ['rev-parse', '--git-path', 'index']);
  if (index.code !== 0) return '';
  const temp = tempIndex(cwd, index.stdout.trim());
  try {
    const env = { GIT_INDEX_FILE: temp.file };
    const added = gitSync(cwd, ['add', '-A', '--', '.'], env);
    if (added.code !== 0) throw new GitError(`git add -A: ${added.stderr.trim()}`);
    const tree = gitSync(cwd, ['write-tree'], env);
    if (tree.code !== 0) throw new GitError(`git write-tree: ${tree.stderr.trim()}`);
    return tree.stdout.trim();
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
}

function tempIndex(cwd: string, index: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'musher-index-'));
  const file = join(dir, 'index');
  const real = isAbsolute(index) ? index : join(cwd, index);
  if (existsSync(real)) copyFileSync(real, file);
  return { dir, file };
}
