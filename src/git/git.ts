/**
 * Git that musher runs itself on the host, in repos agents have written to: nothing the repo configures may execute —
 * no hooks (push too), no fsmonitor daemon, no pager, no `GIT_CONFIG_*` from the environment, and no external diff or
 * textconv in the patch diffs (`NO_EXTERNAL_DIFF`).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { runProcess } from '../core/process.ts';

const MAX_NEW_FILE_BYTES = 20_000;
/** Pathspec hiding vendored code (at any depth) from diffs people and reviewers read. */
const NO_VENDOR = ['.', ':(exclude,glob)**/vendor/**'];
/** For the output people and agents read: a non-ASCII path as text, not octal-quoted (`"\321\204…"`). */
const PLAIN_PATHS = ['-c', 'core.quotePath=false'];
/**
 * For every patch `git diff` prints: `--no-ext-diff` skips `diff.external` and the gitattributes diff drivers,
 * `--no-textconv` the textconv filters — all commands from the repo's config. Not `-c diff.external=`: git 2.54 runs
 * that as a command named «» and the diff dies.
 */
const NO_EXTERNAL_DIFF = ['--no-ext-diff', '--no-textconv'];
/** In front of every git call musher makes: no hooks, no fsmonitor daemon, no pager. */
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat'];
const GIT_ENV_DROPPED = new Set(['GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_SSH_COMMAND']);

export class GitError extends Error {
  override name = 'GitError';
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The host environment without what would make git run something of the repo's or the caller's. */
function gitEnv(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !GIT_ENV_DROPPED.has(key) && !key.startsWith('GIT_CONFIG_')) env[key] = value;
  }
  return { ...env, ...extra };
}

/** `git <args>` in `cwd` with musher's safety flags. */
export async function git(
  cwd: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<GitResult> {
  const done = await runProcess('git', [...NO_HOOKS, ...args], { cwd, env: gitEnv(env), output: 'split' });
  if (done.error) throw done.error;
  return { code: done.code ?? 1, stdout: done.stdout.toString(), stderr: done.stderr.toString() };
}

/** The same, blocking: for the few places that can't await (`WriteContext.revision`). */
export function gitSync(cwd: string, args: readonly string[], env: Readonly<Record<string, string>> = {}): GitResult {
  const proc = spawnSync('git', [...NO_HOOKS, ...args], { cwd, env: gitEnv(env), encoding: 'utf8' });
  if (proc.error) throw proc.error;
  return { code: proc.status ?? 1, stdout: proc.stdout, stderr: proc.stderr };
}

export class GitRepo {
  constructor(readonly path: string) {}

  /** Merge-base with `ref`, or with the remote's default branch. */
  async mergeBase(ref?: string): Promise<string> {
    let base = ref;
    if (base === undefined) {
      const branch = await this.remoteDefaultBranch('origin');
      if (branch === null) throw new GitError(`origin has no default branch in ${this.path}`);
      base = `origin/${branch}`;
    }
    return (await this.git('merge-base', 'HEAD', base)).trim();
  }

  async hasRemote(remote: string): Promise<boolean> {
    return (await this.git('remote')).split(/\s+/).includes(remote);
  }

  /** Asked from git, never guessed: `<remote>/HEAD`, set from the remote itself if it is not known yet. */
  async remoteDefaultBranch(remote: string): Promise<string | null> {
    const known = await this.symbolicRef(`refs/remotes/${remote}/HEAD`);
    if (known) return known.replace(`${remote}/`, '');
    const { code } = await this.run('remote', 'set-head', remote, '--auto');
    const asked = code === 0 ? await this.symbolicRef(`refs/remotes/${remote}/HEAD`) : null;
    return asked ? asked.replace(`${remote}/`, '') : null;
  }

  /** The branch checked out here; null on a detached HEAD. */
  currentBranchName(): Promise<string | null> {
    return this.symbolicRef('HEAD');
  }

  async fetch(remote: string, branch: string): Promise<void> {
    await this.git('fetch', '--quiet', remote, branch);
  }

  async push(remote: string, branch: string): Promise<void> {
    await this.git('push', '--set-upstream', remote, branch);
  }

  async symbolicRef(ref: string): Promise<string | null> {
    const { code, stdout } = await this.run('symbolic-ref', '--quiet', '--short', ref);
    return code === 0 ? stdout.trim() : null;
  }

  async refExists(ref: string): Promise<boolean> {
    return (await this.run('rev-parse', '--verify', '--quiet', ref)).code === 0;
  }

  /** Working-tree diff vs HEAD for `paths`; untracked files are shown whole. */
  async diff(paths: Iterable<string>): Promise<string> {
    const rel = [...new Set([...paths].map((p) => this.relative(p)))].sort();
    if (!rel.length) return '';
    const untracked = new Set(
      (await this.git('ls-files', '-z', '--others', '--exclude-standard', '--', ...rel)).split('\0').filter(Boolean),
    );
    const tracked = rel.filter((p) => !untracked.has(p));
    const parts = tracked.length
      ? [await this.git(...PLAIN_PATHS, 'diff', ...NO_EXTERNAL_DIFF, 'HEAD', '--', ...tracked)]
      : [];
    for (const p of [...untracked].sort()) {
      const content = readFileSync(join(this.path, p), 'utf8').slice(0, MAX_NEW_FILE_BYTES);
      parts.push(`--- /dev/null\n+++ b/${p} (new file)\n${content}`);
    }
    return parts.join('\n');
  }

  async init(userName: string, userEmail: string): Promise<void> {
    await this.git('init', '-q');
    await this.git('config', 'user.name', userName);
    await this.git('config', 'user.email', userEmail);
  }

  async revParse(ref: string): Promise<string> {
    return (await this.git('rev-parse', '--verify', ref)).trim();
  }

  /** Committed and uncommitted changes since `base` (vendor/ left out), untracked files listed after. */
  async diffStat(base: string): Promise<string> {
    const stat = (
      await this.git(...PLAIN_PATHS, 'diff', ...NO_EXTERNAL_DIFF, '--stat', base, '--', ...NO_VENDOR)
    ).trimEnd();
    const untracked = (await this.git('ls-files', '-z', '--others', '--exclude-standard', '--', ...NO_VENDOR))
      .split('\0')
      .filter(Boolean);
    return stat + untracked.map((path) => `\n new file: ${path}`).join('');
  }

  /** Every file git doesn't track, ignored ones included, relative to this dir. */
  async untracked(): Promise<Set<string>> {
    return new Set((await this.git('ls-files', '--others', '-z')).split('\0').filter(Boolean));
  }

  /** Commit subjects reachable from HEAD but not from `base` (merged branches included). */
  async subjectsSince(base: string): Promise<string[]> {
    return (await this.git('log', '--format=%s', `${base}..HEAD`)).split('\n').filter(Boolean);
  }

  async branches(pattern: string): Promise<string[]> {
    return (await this.git('branch', '--list', '--format=%(refname:short)', pattern)).split(/\s+/).filter(Boolean);
  }

  branchExists(branch: string): Promise<boolean> {
    return this.refExists(`refs/heads/${branch}`);
  }

  /** New worktree at `path` on `branch`, creating the branch at `base` unless it already exists. */
  async worktreeAdd(path: string, branch: string, base: string): Promise<void> {
    if (await this.branchExists(branch)) await this.git('worktree', 'add', path, branch);
    else await this.git('worktree', 'add', '-b', branch, path, base);
  }

  async worktrees() {
    const out = await this.git('worktree', 'list', '--porcelain', '-z');
    return out
      .split('\0\0')
      .filter(Boolean)
      .map((block) => {
        const fields = block.split('\0');
        const path = fields.find((field) => field.startsWith('worktree '))?.slice('worktree '.length);
        if (!path) throw new GitError('git worktree list: missing worktree path');
        const ref = fields.find((field) => field.startsWith('branch '))?.slice('branch '.length);
        return {
          path,
          branch: ref?.replace(/^refs\/heads\//, '') ?? null,
          locked: fields.some((field) => field === 'locked' || field.startsWith('locked ')),
          prunable: fields.some((field) => field === 'prunable' || field.startsWith('prunable ')),
        };
      });
  }

  async worktreeRemove(path: string): Promise<void> {
    await this.git('worktree', 'remove', '--force', path);
  }

  async deleteBranch(branch: string): Promise<void> {
    await this.git('branch', '-D', branch);
  }

  /** Stage everything and commit; false when there was nothing to commit. */
  async commitAll(message: string): Promise<boolean> {
    await this.git('add', '-A');
    if ((await this.run('diff', '--cached', '--quiet')).code === 0) return false;
    await this.git('commit', '-m', message);
    return true;
  }

  /** Merge `branch` into HEAD; false (merge left in progress) on conflicts. */
  async merge(branch: string, message: string): Promise<boolean> {
    const { code, stderr } = await this.run('merge', '--no-ff', '-m', message, branch);
    if (code === 0) return true;
    if (await this.mergeInProgress()) return false;
    throw new GitError(`git merge ${branch}: ${stderr.trim()}`);
  }

  async abortMerge(): Promise<void> {
    await this.git('merge', '--abort');
  }

  async mergeInProgress(): Promise<boolean> {
    return (await this.run('rev-parse', '-q', '--verify', 'MERGE_HEAD')).code === 0;
  }

  async unmergedFiles(): Promise<string[]> {
    return (await this.git('diff', '-z', '--name-only', '--diff-filter=U')).split('\0').filter(Boolean);
  }

  /** Ignore `pattern` locally (shared `info/exclude`), without touching the tracked .gitignore. */
  async exclude(pattern: string): Promise<void> {
    const common = (await this.git('rev-parse', '--git-common-dir')).trim();
    const file = join(isAbsolute(common) ? common : join(this.path, common), 'info', 'exclude');
    const lines = existsSync(file)
      ? readFileSync(file, 'utf8')
          .split('\n')
          .filter((l) => l !== '')
      : [];
    if (!lines.includes(pattern)) {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, [...lines, pattern].join('\n') + '\n');
    }
  }

  relative(path: string): string {
    if (!isAbsolute(path)) return path;
    const rel = relative(resolve(this.path), resolve(path));
    return rel.startsWith('..') || isAbsolute(rel) ? path : rel; // outside the repo (a temp file): kept as is
  }

  async git(...args: string[]): Promise<string> {
    const { code, stdout, stderr } = await this.run(...args);
    if (code !== 0) throw new GitError(`git ${args.join(' ')}: ${stderr.trim()}`);
    return stdout;
  }

  run(...args: string[]): Promise<GitResult> {
    return git(this.path, args);
  }
}
