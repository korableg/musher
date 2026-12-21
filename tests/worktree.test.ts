import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { worktree, type Holder, type Workspace } from '../src/flow/actions/git.ts';
import type { NodeContext } from '../src/flow/node.ts';
import { GitError, GitRepo, RunWorkspace, scratchRepo } from '../src/git/index.ts';
import { tempDir } from './toy.ts';

async function repo(): Promise<string> {
  return scratchRepo(join(tempDir('musher-wt-'), 'repo'));
}

test('parallel steps merge into the run branch', async () => {
  const path = await repo();
  const workspace = new RunWorkspace(path, 'T-1', 'T-1-demo');
  const base = await workspace.ensure('HEAD');

  const trees = [await workspace.addStep('s1'), await workspace.addStep('s2')];
  for (const [i, name] of ['a', 'b'].entries()) {
    const tree = trees[i];
    if (!tree) throw new Error();
    writeFileSync(join(tree.repo.path, `${name}.txt`), name);
    expect(await tree.repo.commitAll(`T-1 add ${name}`)).toBe(true);
  }
  for (const tree of trees) {
    expect(await workspace.git.merge(tree.branch, `T-1 merge ${tree.branch}`)).toBe(true);
    await workspace.dropStep(tree.repo, tree.branch);
  }

  expect(existsSync(join(workspace.path, 'a.txt')) && existsSync(join(workspace.path, 'b.txt'))).toBe(true);
  expect(await workspace.git.subjectsSince(base)).toEqual(expect.arrayContaining(['T-1 add a', 'T-1 add b']));
  expect(readdirSync(join(path, '.worktrees'))).toEqual(['repo-T-1-musher']);
  expect(readFileSync(join(path, '.git', 'info', 'exclude'), 'utf8')).toContain('/.worktrees/');
});

test('a conflict leaves the merge in progress; abort clears it', async () => {
  const workspace = new RunWorkspace(await repo(), 'T-2', 'T-2-demo');
  await workspace.ensure('HEAD');
  const trees = [await workspace.addStep('s1'), await workspace.addStep('s2')];
  for (const [i, text] of ['left\n', 'right\n'].entries()) {
    const tree = trees[i];
    if (!tree) throw new Error();
    writeFileSync(join(tree.repo.path, 'README.md'), text);
    await tree.repo.commitAll(`T-2 ${text.trim()}`);
  }

  expect(await workspace.git.merge(trees[0]?.branch ?? '', 'merge s1')).toBe(true);
  expect(await workspace.git.merge(trees[1]?.branch ?? '', 'merge s2')).toBe(false);
  expect(await workspace.git.mergeInProgress()).toBe(true);
  expect(await workspace.git.unmergedFiles()).toEqual(['README.md']);

  await workspace.git.abortMerge();
  expect(await workspace.git.mergeInProgress()).toBe(false);
  expect(readFileSync(join(workspace.path, 'README.md'), 'utf8')).toBe('left\n');
});

test('ensure is idempotent and refuses a worktree on another branch', async () => {
  const path = await repo();
  const workspace = new RunWorkspace(path, 'T-3', 'T-3-demo');
  await workspace.ensure('HEAD');
  await workspace.ensure('HEAD');
  expect(workspace.path).toBe(join(path, '.worktrees', 'repo-T-3-musher'));
  expect(readFileSync(join(path, '.git', 'info', 'exclude'), 'utf8').split('/.worktrees/').length - 1).toBe(1);

  await expect(new RunWorkspace(path, 'T-3', 'T-3-new').ensure('HEAD')).rejects.toThrow(GitError);
});

test('discard removes the worktrees and branches', async () => {
  const path = await repo();
  const workspace = new RunWorkspace(path, 'T-6', 'T-6-demo');
  await workspace.ensure('HEAD');
  await workspace.addStep('s1'); // a leftover of an interrupted wave

  await workspace.discard();

  expect(readdirSync(join(path, '.worktrees'))).toEqual([]);
  expect(await new GitRepo(path).branches('T-6*')).toEqual([]);
});

test('discard removes a worktree switched to another branch, with both branches', async () => {
  const path = await repo();
  const workspace = new RunWorkspace(path, 'T-8', 'T-8-demo');
  await workspace.ensure('HEAD');
  expect(await workspace.switchedTo()).toBeNull();
  await workspace.git.git('switch', '-c', 'T-8-other');
  writeFileSync(join(workspace.path, 'other.txt'), 'other');
  await workspace.git.commitAll('T-8 on the other branch');

  expect(await workspace.switchedTo()).toBe('T-8-other');
  await workspace.discard();

  expect(readdirSync(join(path, '.worktrees'))).toEqual([]);
  expect(await new GitRepo(path).branches('T-8*')).toEqual([]);
  expect(await workspace.switchedTo()).toBeNull();
});

test('switchedTo is null when the repo is gone', async () => {
  const path = await repo();
  const workspace = new RunWorkspace(path, 'T-12', 'T-12-demo');
  await workspace.ensure('HEAD');
  rmSync(path, { recursive: true });
  expect(await workspace.switchedTo()).toBeNull();
});

test("discard leaves another run's -2 worktree and its steps alone", async () => {
  const path = await repo();
  const first = new RunWorkspace(path, 'T-7', 'T-7-demo');
  const second = new RunWorkspace(path, 'T-7-2', 'T-7-demo-2');
  await first.ensure('HEAD');
  await second.ensure('HEAD');
  await first.addStep('s1'); // a leftover of an interrupted wave
  const other = await second.addStep('s1');

  await first.discard();

  expect(readdirSync(join(path, '.worktrees')).sort()).toEqual(['repo-T-7-2-musher', 'repo-T-7-2-s1-musher']);
  expect(existsSync(other.repo.path)).toBe(true);
  expect(await new GitRepo(path).branches('T-7-demo*')).toEqual(['T-7-demo-2', 'T-7-demo-2--s1']);
});

test('without a remote the base is the local branch, with a warning', async () => {
  const path = await repo();
  const choice = await new RunWorkspace(path, 'T-9', 'T-9-demo').latestDefaultBase();
  expect<string | null>(choice.ref).toBe(await new GitRepo(path).currentBranchName());
  expect(choice.warning).toMatch(/нет remote/);
});

test("a step worktree gets the run's untracked .musher dir", async () => {
  const workspace = new RunWorkspace(await repo(), 'T-10', 'T-10-demo');
  await workspace.ensure('HEAD');
  mkdirSync(join(workspace.path, '.musher', 'replace', 'p'), { recursive: true });
  writeFileSync(join(workspace.path, '.musher', 'replace', 'p', 'go.mod'), 'module example.com/p\n');

  const step = await workspace.addStep('s1');

  expect(existsSync(join(step.repo.path, '.musher', 'replace', 'p', 'go.mod'))).toBe(true);
});

test('diff stat leaves vendor out', async () => {
  const git = new GitRepo(await repo());
  const base = await git.revParse('HEAD');
  for (const path of ['app/x.go', 'vendor/dep/y.go', 'external/vendor/dep/z.go']) {
    mkdirSync(join(git.path, path, '..'), { recursive: true });
    writeFileSync(join(git.path, path), 'package x\n');
  }
  await git.commitAll('change');

  const stat = await git.diffStat(base);

  expect(stat).toContain('app/x.go');
  expect(stat).not.toContain('vendor');
});

describe('worktree with reuse', () => {
  const ctxOf = (base: string, said: string[]) =>
    ({ dryRun: false, baseRef: base, emit: (e: { text: string }) => said.push(e.text) }) as unknown as NodeContext;
  const nobody: Holder = () => null;

  async function left(): Promise<{ path: string; base: string; first: Workspace }> {
    const path = await repo();
    const base = (await new GitRepo(path).currentBranchName()) ?? 'HEAD';
    const target = { repo: path, name: 'T-11', branch: 'T-11-old' };
    const first = await worktree(target, [], nobody, ctxOf(base, []));
    return { path, base, first };
  }

  test('a missing registered directory reserves its name for other runs, even with a different branch', async () => {
    const { path, base, first } = await left();
    rmSync(first.workdir, { recursive: true });
    const target = { repo: path, name: first.name, branch: 'T-11-fresh' };
    const made = await worktree(target, [], nobody, ctxOf(base, []));
    expect(made.name).toBe('T-11-2');
    await new RunWorkspace(path, made.name, made.branch).discard();
    expect((await new GitRepo(path).worktrees()).some((tree) => tree.path === first.workdir)).toBe(true);
  });

  test('resume restores only the recorded branch, keeping its commits', async () => {
    const { path, base, first } = await left();
    writeFileSync(join(first.workdir, 'committed'), 'kept');
    await new GitRepo(first.workdir).commitAll('before interruption');
    rmSync(first.workdir, { recursive: true });
    const target = { repo: path, name: first.name, branch: first.branch, reuse: true };
    await worktree(target, [first], nobody, ctxOf(base, []));
    expect(readFileSync(join(first.workdir, 'committed'), 'utf8')).toBe('kept');
  });

  test('a locked registration cannot be restored or discarded', async () => {
    const { path, base, first } = await left();
    await new GitRepo(path).git('worktree', 'lock', first.workdir);
    rmSync(first.workdir, { recursive: true });
    const target = { repo: path, name: first.name, branch: first.branch, reuse: true };
    await expect(worktree(target, [first], nobody, ctxOf(base, []))).rejects.toThrow(/заблокирован/);
    await expect(new RunWorkspace(path, first.name, first.branch).discard()).rejects.toThrow(/заблокирован/);
    expect(await new GitRepo(path).branchExists(first.branch)).toBe(true);
  });

  test("takes over another run's worktree with uncommitted work, on its own branch", async () => {
    const { path, base, first } = await left();
    writeFileSync(join(first.workdir, 'wip.txt'), 'wip');
    const said: string[] = [];

    const target = { repo: path, name: 'T-11', branch: 'T-11-new', reuse: true };
    const made = await worktree(target, [], () => ({ run: 'r1', alive: false }), ctxOf(base, said));

    expect(made).toEqual(first);
    expect(said[0]).toMatch(/по T-11 уже есть незамердженный worktree прогона r1 — продолжаю в нём, ветка T-11-old/);
    expect(await new GitRepo(path).branchExists('T-11-new')).toBe(false);
  });

  test('takes over one whose commits the base lacks; its base commit is where it left the base', async () => {
    const { path, base, first } = await left();
    writeFileSync(join(first.workdir, 'done.txt'), 'done');
    await new GitRepo(first.workdir).commitAll('T-11 done');
    writeFileSync(join(path, 'later.txt'), 'later');
    await new GitRepo(path).commitAll('later on the base');

    const target = { repo: path, name: 'T-11', branch: 'T-11-new', reuse: true };
    const made = await worktree(target, [], nobody, ctxOf(base, []));

    expect(made).toMatchObject({ name: 'T-11', branch: 'T-11-old', base_commit: first.base_commit });
  });

  test('one a live run drives fails', async () => {
    const { path, base, first } = await left();
    writeFileSync(join(first.workdir, 'wip.txt'), 'wip');
    const target = { repo: path, name: 'T-11', branch: 'T-11-new', reuse: true };

    const busy = worktree(target, [], () => ({ run: 'r1', alive: true }), ctxOf(base, []));

    await expect(busy).rejects.toThrow(/сейчас занят прогоном r1/);
  });

  test('a merged one (nothing the base lacks) is left alone: a -2 beside it, as without reuse', async () => {
    const { path, base } = await left();

    const target = { repo: path, name: 'T-11', branch: 'T-11-new', reuse: true };
    const made = await worktree(target, [], nobody, ctxOf(base, []));

    expect(made).toMatchObject({ name: 'T-11-2', branch: 'T-11-new-2' });
  });

  test("this run's own, taken over before, is the one on resume", async () => {
    const { path, base, first } = await left();
    writeFileSync(join(first.workdir, 'wip.txt'), 'wip');
    const target = { repo: path, name: 'T-11', branch: 'T-11-new', reuse: true };
    const made = await worktree(target, [], nobody, ctxOf(base, []));
    rmSync(join(first.workdir, 'wip.txt')); // nothing the base lacks now: still ours

    expect(await worktree(target, [made], nobody, ctxOf(base, []))).toMatchObject({ name: 'T-11', branch: 'T-11-old' });
  });
});
