import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, expect, test } from 'bun:test';
import { revision, revisionSync } from '../src/git/revision.ts';
import { tempDir } from './toy.ts';

function sh(cwd: string, ...args: string[]): string {
  const proc = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (proc.status !== 0) throw new Error(`git ${args.join(' ')}: ${proc.stderr}`);
  return proc.stdout;
}

let repo: string;

beforeAll(() => {
  expect(spawnSync('git', ['--version']).status).toBe(0); // a real git, or nothing here means anything
  repo = tempDir('musher-rev-');
  sh(repo, 'init', '-q');
  writeFileSync(join(repo, '.gitignore'), '/build/\n');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  writeFileSync(join(repo, 'b.txt'), 'b\n');
  sh(repo, 'add', '-A');
  sh(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
});

test("an untracked and a deleted tracked file change the hash, an ignored one doesn't", async () => {
  const clean = await revision(repo);
  expect(clean).toBe(sh(repo, 'rev-parse', 'HEAD^{tree}').trim()); // nothing changed: the commit's tree

  mkdirSync(join(repo, 'build'), { recursive: true });
  writeFileSync(join(repo, 'build', 'out.bin'), 'ELF');
  expect(await revision(repo)).toBe(clean);

  writeFileSync(join(repo, 'new.txt'), 'new\n');
  const untracked = await revision(repo);
  expect(untracked).not.toBe(clean);

  rmSync(join(repo, 'b.txt'));
  const deleted = await revision(repo);
  expect(deleted).not.toBe(untracked);
  expect(revisionSync(repo)).toBe(deleted);

  expect(sh(repo, 'status', '--porcelain')).toContain('?? new.txt'); // the real index untouched
  expect(sh(repo, 'diff', '--cached', '--name-only')).toBe('');
  expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('a\n');
});

test('not a git repo: empty', async () => {
  expect(await revision(tempDir('musher-norepo-'))).toBe('');
});
