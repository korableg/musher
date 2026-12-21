/**
 * Where a run writes code: `<repo>/.worktrees/<repo>-<name>-musher` on the run branch. Parallel steps get their own
 * `<repo>-<name>-<step>-musher` worktree on `<branch>--<step>`, branched from the run branch's HEAD and merged back
 * into it. The developer's own working tree is never touched.
 */

import { cpSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { GitError, GitRepo } from './git.ts';

const WORKTREES_DIR = '.worktrees';
/** Run-local files every step worktree needs too (a scenario's scripts write there); git-excluded. */
const UNTRACKED_RUN_DIRS = ['.musher'];

interface BaseChoice {
  ref: string;
  warning: string | null; // set when the freshest default branch could not be used
}

/** A throwaway repository with one commit, for dry runs. */
export async function scratchRepo(path: string): Promise<string> {
  if (existsSync(join(path, '.git'))) return path;
  mkdirSync(path, { recursive: true });
  const repo = new GitRepo(path);
  await repo.init('musher dry-run', 'dry-run@musher.local');
  writeFileSync(join(path, 'README.md'), 'dry-run scratch repo\n');
  await repo.commitAll('Initial commit');
  return path;
}

export class RunWorkspace {
  readonly path: string;
  private readonly main: GitRepo;
  private readonly root: string;
  private readonly repoName: string;

  constructor(
    repo: string,
    private readonly name: string,
    readonly branch: string,
  ) {
    this.main = new GitRepo(repo);
    this.root = join(repo, WORKTREES_DIR);
    this.repoName = basename(repo);
    this.path = join(this.root, this.dirName());
  }

  /** The worktree's directory name: the run's, or a step's when `stepId` is given. */
  private dirName(stepId?: string): string {
    return [this.repoName, this.name, ...(stepId === undefined ? [] : [stepId]), 'musher'].join('-');
  }

  get git(): GitRepo {
    return new GitRepo(this.path);
  }

  /** Fetch the remote's default branch (as git reports it) and branch from it; degrade, saying why. */
  async latestDefaultBase(remote = 'origin'): Promise<BaseChoice> {
    if (!(await this.main.hasRemote(remote))) {
      const local = (await this.main.currentBranchName()) ?? 'HEAD';
      const warning = `нет remote ${remote} — ветка от текущей локальной ${local}`;
      return { ref: local, warning };
    }
    const branch = await this.main.remoteDefaultBranch(remote);
    if (branch === null) {
      const warning = `git не знает HEAD у ${remote} — ветка от текущего HEAD`;
      return { ref: 'HEAD', warning };
    }
    const ref = `${remote}/${branch}`;
    try {
      await this.main.fetch(remote, branch);
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      return { ref, warning: `fetch не удался (${error.message}) — беру последний известный ${ref}` };
    }
    return { ref, warning: null };
  }

  /** Create the run worktree (or reuse it on resume); returns the commit the run branch started from. */
  async ensure(base: string, owned = false): Promise<string> {
    await this.main.exclude(`/${WORKTREES_DIR}/`);
    const baseCommit = await this.main.revParse(base);
    const trees = await this.main.worktrees();
    const entry = trees.find((tree) => tree.path === this.path);
    if (entry?.locked) throw new GitError(`worktree ${this.path} заблокирован`);
    if (!existsSync(join(this.path, '.git'))) {
      if (owned && !(await this.main.branchExists(this.branch)))
        throw new GitError(`ветка ${this.branch} для восстановления worktree отсутствует`);
      if (entry) {
        if (
          !owned ||
          !entry.prunable ||
          entry.branch !== this.branch ||
          existsSync(this.path) ||
          trees.some((tree) => tree !== entry && tree.branch === this.branch)
        )
          throw new GitError(`worktree ${this.path} нельзя безопасно восстановить`);
        await this.main.git('worktree', 'add', '--force', this.path, this.branch);
      } else {
        await this.main.worktreeAdd(this.path, this.branch, baseCommit);
      }
    } else {
      const current = await this.git.currentBranchName();
      if (current !== this.branch) {
        throw new GitError(
          `worktree ${this.path} уже на ветке ${current}, а прогону нужна ${this.branch}: ` +
            'удали прогон (`musher discard`) или переключи вручную',
        );
      }
    }
    return baseCommit;
  }

  /**
   * The branch the run worktree was switched to since the run made it (by the developer or an agent: `git switch`
   * there), or null — still on the run's branch, detached, gone, or the repo itself is unreadable.
   */
  async switchedTo(): Promise<string | null> {
    if (!existsSync(this.main.path)) return null;
    try {
      const own = (await this.main.worktrees()).find((entry) => entry.path === this.path);
      return own?.branch && own.branch !== this.branch ? own.branch : null;
    } catch (error) {
      if (error instanceof GitError) return null;
      throw error;
    }
  }

  /**
   * Remove the run worktree, its branch, and leftover step worktrees (found by their branch `<branch>--*`, never by
   * a directory name: another run's `<name>-2` worktree looks alike) — the run's commits go with them. A worktree
   * switched to another branch (`switchedTo`) goes too, with that branch: the directory is the run's own.
   */
  async discard(): Promise<void> {
    const steps = `${this.branch}--`;
    const trees = await this.main.worktrees();
    const own = trees.find((entry) => entry.path === this.path);
    if (own?.locked) throw new GitError(`worktree ${this.path} заблокирован`);
    const switched = own?.branch && own.branch !== this.branch ? own.branch : null;
    for (const entry of trees) {
      if (entry.branch?.startsWith(steps)) await this.main.worktreeRemove(entry.path);
    }
    if (own) await this.main.worktreeRemove(this.path);
    const branches = [...(await this.main.branches(`${this.branch}--*`)), this.branch];
    if (switched !== null) branches.push(switched);
    for (const branch of branches) {
      if (await this.main.branchExists(branch)) await this.main.deleteBranch(branch);
    }
  }

  async exclude(pattern: string): Promise<void> {
    await this.main.exclude(pattern);
  }

  /** A fresh worktree for one parallel step, starting from what the run branch has merged so far. */
  async addStep(stepId: string): Promise<{ repo: GitRepo; branch: string }> {
    const path = join(this.root, this.dirName(stepId));
    const branch = `${this.branch}--${stepId}`;
    await this.drop(path, branch); // leftovers of an interrupted wave
    await this.main.worktreeAdd(path, branch, await this.git.revParse('HEAD'));
    for (const dir of UNTRACKED_RUN_DIRS) {
      const from = join(this.path, dir);
      if (existsSync(from) && statSync(from).isDirectory()) cpSync(from, join(path, dir), { recursive: true });
    }
    return { repo: new GitRepo(path), branch };
  }

  async dropStep(step: GitRepo, branch: string): Promise<void> {
    await this.drop(step.path, branch);
  }

  private async drop(path: string, branch: string): Promise<void> {
    if (existsSync(path)) await this.main.worktreeRemove(path);
    if (await this.main.branchExists(branch)) {
      try {
        await this.main.deleteBranch(branch);
      } catch (error) {
        if (!(error instanceof GitError)) throw error; // still checked out somewhere: worktreeAdd reuses it
      }
    }
  }
}
