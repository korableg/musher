/**
 * Git that musher runs itself, never with the repo's hooks: the run's worktree, a commit, a push — the ops of the
 * scenario protocol's `git` action of those names (`revision` is `NodeContext.revision`). An op that fails throws a
 * `GitError` (the action's `error`); anything else thrown is musher's own trouble or a call off the contract.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { Info } from '../../core/events.ts';
import { GitError, GitRepo } from '../../git/git.ts';
import { RunWorkspace, scratchRepo } from '../../git/worktree.ts';
import type { NodeContext } from '../node.ts';

// --- the run's worktree -------------------------------------------------------------------------------------------

/** A worktree a run writes code in (a step's `worktree` action makes it): `discard` removes it with its branch. */
export const Workspace = z.object({
  repo: z.string(),
  name: z.string(),
  branch: z.string(),
  workdir: z.string(),
  base_commit: z.string(),
});
export type Workspace = z.output<typeof Workspace>;

interface WorktreeTarget {
  repo: string; // the repo it branches from (`GitCall.cwd`)
  name: string; // the worktree: `<repo>/.worktrees/<repo>-<name>-musher`
  branch: string;
  base?: string | null; // default: --base, else the freshly fetched default branch of origin
  reuse?: boolean; // a worktree of the name another run left with work the base lacks: taken over on its branch
}

/** The run that records a worktree among its own (other than this one), and whether a live process drives it. */
export type Holder = (workdir: string) => { run: string; alive: boolean } | null;

/**
 * Creates (or reuses on resume) the worktree. A branch or worktree another run holds is left alone: this run takes
 * `<name>-2` on `<branch>-2`, and so on (`worktrees`: the run's own, reused) — unless `reuse` and that worktree has
 * work the base lacks (`left`). A dry run works in a scratch repo named after the real one.
 */
export async function worktree(
  target: WorktreeTarget,
  worktrees: readonly Workspace[],
  held: Holder,
  ctx: NodeContext,
): Promise<Workspace> {
  let repo = target.repo;
  if (ctx.dryRun) {
    repo = await scratchRepo(ctx.scratchRepo(repo));
  } else if (!existsSync(join(repo, '.git'))) {
    throw new GitError(`репозиторий ${repo} не найден`);
  }
  let base = target.base ?? ctx.baseRef;
  if (!base) {
    const choice = await new RunWorkspace(repo, target.name, target.branch).latestDefaultBase();
    base = choice.ref;
    if (choice.warning) ctx.emit(new Info('git', choice.warning, true));
  }
  const adopted = target.reuse ? await left(repo, target.name, base, worktrees, held, ctx) : null;
  const { name, branch } = adopted ?? (await free(repo, target, worktrees, ctx));
  const workspace = new RunWorkspace(repo, name, branch);
  const own = worktrees.some((w) => w.repo === repo && w.workdir === workspace.path && w.branch === branch);
  const holder = held(workspace.path);
  if (holder?.alive) throw new GitError(`worktree ${workspace.path} занят прогоном ${holder.run}`);
  let baseCommit = await workspace.ensure(base, own && !holder);
  if (adopted) baseCommit = await workspace.git.mergeBase(base); // where its branch left the base, not the base now
  const made = `worktree ${workspace.path} · ветка ${branch} от ${base} (${baseCommit.slice(0, 8)})`;
  ctx.emit(new Info('git', made));
  return { repo, name, branch, workdir: workspace.path, base_commit: baseCommit };
}

/**
 * The worktree of `name` (or `<name>-N`) to go on with: this run's own, else one another run left with work `base`
 * lacks — uncommitted changes or commits not in it (a squash-merged branch looks unmerged). One a live run drives
 * fails the node; none: null, `free` decides.
 */
async function left(
  repo: string,
  name: string,
  base: string,
  worktrees: readonly Workspace[],
  held: Holder,
  ctx: NodeContext,
): Promise<{ name: string; branch: string } | null> {
  const numbered = (w: Workspace) => w.name.startsWith(`${name}-`) && /^\d+$/.test(w.name.slice(name.length + 1));
  const own = worktrees.find((w) => w.repo === repo && (w.name === name || numbered(w)));
  if (own) return { name: own.name, branch: own.branch };
  for (let n = 1; n < 100; n++) {
    const candidate = n === 1 ? name : `${name}-${n}`;
    const path = new RunWorkspace(repo, candidate, '').path;
    if (!existsSync(join(path, '.git'))) continue;
    const tree = new GitRepo(path);
    const branch = await tree.currentBranchName();
    if (branch === null || !(await unmerged(tree, base))) continue;
    const holder = held(path);
    if (holder?.alive) {
      const busy = `worktree ${path} (ветка ${branch}) сейчас занят прогоном ${holder.run} — дождись его или останови`;
      throw new GitError(busy);
    }
    const whose = holder ? `прогона ${holder.run}` : 'без прогона';
    const note = `по ${name} уже есть незамердженный worktree ${whose} — продолжаю в нём, ветка ${branch}`;
    ctx.emit(new Info('git', note, true));
    return { name: candidate, branch };
  }
  return null;
}

/** Whether the worktree has work `base` lacks: uncommitted changes, or a HEAD that isn't in it. */
async function unmerged(tree: GitRepo, base: string): Promise<boolean> {
  if ((await tree.git('status', '--porcelain')).trim()) return true;
  return (await tree.run('merge-base', '--is-ancestor', 'HEAD', base)).code !== 0;
}

/** The name and branch, or the first `-N` of them no other run holds; this run's own are reused. */
async function free(
  repo: string,
  target: WorktreeTarget,
  worktrees: readonly Workspace[],
  ctx: NodeContext,
): Promise<{ name: string; branch: string }> {
  const ours = worktrees.filter((w) => w.repo === repo);
  const git = new GitRepo(repo);
  const registered = await git.worktrees();
  for (let n = 1; n < 100; n++) {
    const name = n === 1 ? target.name : `${target.name}-${n}`;
    const branch = n === 1 ? target.branch : `${target.branch}-${n}`;
    const path = new RunWorkspace(repo, name, branch).path;
    const own = ours.some((w) => w.workdir === path && w.branch === branch);
    const taken =
      registered.some((entry) => entry.path === path) || existsSync(path) || (await git.branchExists(branch));
    if (own || !taken) {
      if (n > 1 && !own) {
        const note = `ветка ${target.branch} или каталог worktree заняты — этот прогон на ${branch}`;
        ctx.emit(new Info('git', note, true));
      }
      return { name, branch };
    }
  }
  throw new GitError(`нет свободного имени для ветки ${target.branch}`);
}

// --- a commit -----------------------------------------------------------------------------------------------------

interface CommitTarget {
  message: string;
  cwd?: string | null; // default: the node's workdir (the run's repo)
}

interface Committed {
  message: string;
  committed: boolean; // false: nothing to commit
}

/**
 * Commits everything in the worktree with `message`; nothing to commit is fine. Done once: musher's own effect keyed
 * `commit:<cwd>:<tree>` (`ctx.effect`, never on the wire) whose check is "HEAD has this subject and tree".
 */
export async function commit(target: CommitTarget, ctx: NodeContext): Promise<Committed> {
  const { message } = target;
  const where = target.cwd ?? ctx.workdir;
  const repo = new GitRepo(where);
  const tree = await ctx.revision(where);
  const done = await ctx.effect(`commit:${where}:${tree}`, {
    async check() {
      const head = await repo.run('log', '-1', '--format=%s%x00%T');
      const [subject, headTree] = head.stdout.trim().split('\0');
      return head.code === 0 && subject === message && headTree === tree ? { message, committed: true } : undefined;
    },
    perform: async () => ({ message, committed: await repo.commitAll(message) }),
  });
  ctx.emit(new Info('git', done.committed ? `коммит «${message}»` : 'нечего коммитить'));
  return done;
}

// --- a push -------------------------------------------------------------------------------------------------------

interface PushTarget {
  branch: string; // required: musher knows no workspace to take it from
  cwd?: string | null; // default: the node's workdir (the run's repo)
}

interface Pushed {
  branch: string;
  pushed: boolean; // false: a dry run
}

/** Pushes the branch to origin (idempotent). A dry run's scratch repo has no remote: nothing is pushed. */
export async function push(target: PushTarget, ctx: NodeContext): Promise<Pushed> {
  const { branch } = target;
  if (!branch) throw new Error('no branch'); // the run fails with `<node>: no branch`
  if (!ctx.dryRun) await new GitRepo(target.cwd ?? ctx.workdir).push('origin', branch);
  ctx.emit(new Info('git', `push ${branch}${ctx.dryRun ? ' (dry-run: пропущен)' : ''}`));
  return { branch, pushed: !ctx.dryRun };
}
