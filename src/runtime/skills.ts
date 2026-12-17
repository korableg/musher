import { createHash, type Hash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { resolvePath } from '../core/paths.ts';
import { SkillId } from '../flow/agent.ts';

function copyTree(source: string, target: string, path: string, hash: Hash): void {
  const from = join(source, path);
  const to = join(target, path);
  const stat = lstatSync(from);
  if (stat.isSymbolicLink() || realpathSync(from) !== from)
    throw new Error(`skills: symbolic links are unsupported: ${from}`);
  if (stat.isDirectory()) {
    hash.update(JSON.stringify(['directory', path]));
    mkdirSync(to);
    chmodSync(to, 0o755);
    for (const name of readdirSync(from).sort()) copyTree(source, target, join(path, name), hash);
    return;
  }
  if (path.endsWith('/SKILL.md') && path.split('/').length !== 2)
    throw new Error('skills: nested skill definitions are unsupported');
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`skills: expected a regular, unlinked file at ${from}`);
  const fd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || realpathSync(from) !== from)
      throw new Error(`skills: file changed during snapshot: ${from}`);
    const bytes = readFileSync(fd);
    const executable = Boolean(stat.mode & 0o111);
    hash.update(JSON.stringify(['file', path, executable, bytes.length])).update(bytes);
    writeFileSync(to, bytes, { flag: 'wx' });
    chmodSync(to, executable ? 0o555 : 0o444);
  } finally {
    closeSync(fd);
  }
}

function definition(path: string, id: string): void {
  const file = join(path, id, 'SKILL.md');
  if (!existsSync(file) || !lstatSync(file).isFile()) throw new Error(`skills: missing ${id}/SKILL.md`);
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readFileSync(file, 'utf8'))?.[1];
  const meta: unknown = header && parse(header);
  if (
    !meta ||
    typeof meta !== 'object' ||
    !('name' in meta) ||
    meta.name !== id ||
    !('description' in meta) ||
    typeof meta.description !== 'string' ||
    !meta.description.trim() ||
    'hooks' in meta
  )
    throw new Error(`skills: ${id}/SKILL.md requires matching name, description and no hooks`);
}

/** The scenario sends the IDs with each call, possibly after a command has created the shared VM. Pin the trusted
 * source before that VM starts. Publish only complete selections in the read-only mount. The run lease serializes
 * processes; within a process each publication is synchronous, including the final atomic rename. */
export class RunSkills {
  readonly mount: string;

  constructor(
    private readonly state: string,
    private readonly source: string,
  ) {
    this.mount = join(state, 'selections');
  }

  prepare(resuming = false): void {
    const catalog = join(this.state, 'catalog');
    if (resuming && (!existsSync(catalog) || !existsSync(this.mount)))
      throw new Error('run skill snapshot is missing; restore it before resuming');
    if (existsSync(catalog)) return;
    const source = realpathSync(this.source);
    const state = resolvePath(this.state);
    if (state === source || state.startsWith(source + '/') || source.startsWith(state + '/'))
      throw new Error('skills.root must be separate from the run skill snapshot directory');
    mkdirSync(this.mount, { recursive: true });
    chmodSync(this.mount, 0o755);
    const temp = mkdtempSync(join(this.state, '.catalog-'));
    try {
      for (const id of readdirSync(source).sort()) {
        if (!SkillId.safeParse(id).success) continue;
        const entry = lstatSync(join(source, id));
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const hash = createHash('sha256');
        if (entry.isDirectory() && !lstatSync(join(source, id, 'SKILL.md'), { throwIfNoEntry: false })) continue;
        copyTree(source, temp, id, hash);
        writeFileSync(join(temp, '.' + id + '.sha256'), hash.digest('hex'));
        definition(temp, id);
      }
      renameSync(temp, catalog);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  selection(ids: readonly string[]): string {
    const catalog = join(this.state, 'catalog');
    const selected = [...new Set(ids)].sort();
    const hashes: string[] = [];
    for (const id of selected) {
      if (!SkillId.safeParse(id).success || !existsSync(join(catalog, id)))
        throw new Error(`skills: unknown skill ID ${JSON.stringify(id)}`);
      hashes.push(readFileSync(join(catalog, '.' + id + '.sha256'), 'utf8'));
    }
    const digest = createHash('sha256')
      .update(JSON.stringify([selected, hashes]))
      .digest('hex');
    const plugin = join(this.mount, digest);
    if (existsSync(plugin)) return plugin;
    const temp = mkdtempSync(join(this.state, '.selection-'));
    try {
      chmodSync(temp, 0o755);
      const skills = join(temp, 'skills');
      mkdirSync(skills);
      chmodSync(skills, 0o755);
      for (const id of selected) cpSync(join(catalog, id), join(skills, id), { recursive: true });
      const metadata = join(temp, '.claude-plugin');
      mkdirSync(metadata);
      chmodSync(metadata, 0o755);
      const manifest = join(metadata, 'plugin.json');
      writeFileSync(manifest, JSON.stringify({ name: 'musher-shared' }));
      chmodSync(manifest, 0o444);
      renameSync(temp, plugin);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    return plugin;
  }
}
