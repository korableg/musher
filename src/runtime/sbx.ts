import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { readSecrets } from '../config/env.ts';
import type { SbxConfig } from '../config/model.ts';
import { errorMessage } from '../core/errors.ts';
import { resolvePath } from '../core/paths.ts';
import { runProcess } from '../core/process.ts';
import type { AgentRun, Launch } from '../provider/base.ts';
import type { AgentRuntime, PreparedRun, RuntimeEnvironment, RuntimeExtra, RuntimeRun } from './base.ts';
import { layerPreamble } from './context.ts';
import { launchEnvironment } from './environment.ts';
import { gitLayout } from './mounts.ts';
import { RunSkills } from './skills.ts';

export type SbxCall = (
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
) => Promise<{ code: number; out: string }>;

export function sbxCli(binary = 'sbx', timeoutMs = 120_000): SbxCall {
  return async (args, env) => {
    const done = await runProcess(binary, args, {
      output: 'merged',
      timeoutMs,
      group: true,
      env: env && { ...process.env, ...env },
    });
    if (done.timedOut) return { code: 124, out: `sbx timed out after ${timeoutMs} ms` };
    return { code: done.error ? 127 : (done.code ?? 1), out: done.error?.message ?? done.output.toString('utf8') };
  };
}

function diagnostic(output: string, secrets: readonly string[]): string {
  let safe = output;
  for (const value of Object.values(readSecrets(secrets))) safe = safe.split(value).join('<REDACTED>');
  return safe.trim().slice(-2000);
}

export async function checkSbxNetworkPolicy(call: SbxCall, secrets: readonly string[]): Promise<void> {
  const checked = await call(['policy', 'inspect', 'local-policy', '--json']);
  if (checked.code !== 0)
    throw new Error(
      `sbx network policy check failed: ${diagnostic(checked.out, secrets) || `sbx exited with code ${checked.code}`}`,
    );
}

interface SbxOptions extends RuntimeExtra {
  skillsRoot?: string;
  run: RuntimeRun;
  runtimeEnvironment?: () => Promise<RuntimeEnvironment>;
}

interface AgentTarget {
  spec: AgentRun['spec'];
  extra: RuntimeExtra;
}

const Manifest = z.strictObject({
  name: z.string(),
  binary: z.string(),
  signature: z.string(),
  agent: z.enum(['claude', 'codex', 'shell']),
  common: z.boolean(),
  template: z.string().nullable(),
  mounts: z.array(z.strictObject({ path: z.string(), readonly: z.boolean() })),
});
type Manifest = z.output<typeof Manifest>;

function readManifest(path: string): Manifest | null {
  if (!existsSync(path)) return null;
  try {
    return Manifest.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    throw new Error(`run sandbox manifest ${path} is unreadable: ${errorMessage(error)}`);
  }
}

function beneath(path: string, root: string): boolean {
  const rest = relative(root, path);
  return rest === '' || (!isAbsolute(rest) && rest !== '..' && !rest.startsWith(`..${sep}`));
}

export function sandboxLocation(run: Pick<RuntimeRun, 'id' | 'stateDir'>): { name: string; manifest: string } {
  const key = createHash('sha256')
    .update(`${resolvePath(run.stateDir)}\0${run.id}`)
    .digest('hex')
    .slice(0, 24);
  return { name: `musher-run-${key}`, manifest: join(run.stateDir, 'sandboxes', `${key}.json`) };
}

function skillState(run: Pick<RuntimeRun, 'id' | 'stateDir'>): string {
  return join(resolvePath(run.stateDir), 'skills', sandboxLocation(run).name);
}

class SbxLaunch implements Launch {
  private readonly variables: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string>>;

  constructor(
    readonly name: string,
    private readonly binary: string,
    private readonly cwd: string,
    variables: Readonly<Record<string, string>> = {},
    env: Readonly<Record<string, string>> = {},
  ) {
    this.variables = variables;
    this.env = env;
  }

  argv(command: readonly string[]): string[] {
    return [
      this.binary,
      'exec',
      '--no-progress',
      '-i',
      '-w',
      this.cwd,
      ...Object.entries(this.variables).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
      ...Object.keys(this.env).flatMap((key) => ['--env', key]),
      this.name,
      ...command,
    ];
  }
}

export class SbxRuntime implements AgentRuntime {
  private readonly call: SbxCall;
  private readonly skills?: RunSkills;
  private skillsPrepared = false;
  private ready: Promise<Manifest> | null = null;
  private closed = false;

  constructor(
    private readonly config: SbxConfig,
    private readonly opts: SbxOptions,
    call?: SbxCall,
  ) {
    this.call = call ?? sbxCli(config.binary);
    if (opts.skillsRoot) this.skills = new RunSkills(skillState(opts.run), opts.skillsRoot);
  }

  async start(): Promise<void> {
    const found = await this.call(['version']);
    if (found.code !== 0) throw new Error(`sbx is not available: ${diagnostic(found.out, this.config.secrets)}`);
  }

  private planMounts(): Manifest['mounts'] {
    const mounts = new Map<string, boolean>();
    const add = (path: string, readonly: boolean) => {
      const resolved = resolvePath(path);
      if (resolved.includes(':')) throw new Error(`sbx workspace path cannot contain a colon: ${resolved}`);
      mounts.set(resolved, readonly || (mounts.get(resolved) ?? false));
    };
    for (const mount of this.config.mounts) add(mount.path, mount.mode === 'ro');
    const automatic = (path: string) => {
      const resolved = resolvePath(path);
      if (![...mounts.keys()].some((root) => beneath(resolved, root))) add(resolved, false);
    };
    for (const repo of [this.opts.run.repo, ...(this.opts.run.workspaces ?? [])]) {
      const layout = gitLayout(repo);
      automatic(layout.repo);
      for (const path of layout.gitDirs) automatic(path);
    }
    for (const dir of this.opts.shared ?? []) automatic(dir);
    for (const dir of this.opts.readonly ?? []) add(dir, true);
    if (this.skills) {
      const state = skillState(this.opts.run);
      if (resolvePath(state) !== state) throw new Error('run skill snapshot location must not contain symbolic links');
      for (const [path, readonly] of mounts) {
        if (!readonly && (beneath(state, path) || beneath(path, state)))
          throw new Error('the run skill snapshot must be outside writable sandbox mounts');
      }
      add(this.skills.mount, true);
    }
    return [...mounts]
      .map(([path, readonly]) => ({ path, readonly }))
      .sort((a, b) => a.path.split('/').length - b.path.split('/').length || Number(a.readonly) - Number(b.readonly));
  }

  private prepareSkills(ids?: readonly string[]): string | undefined {
    if (!this.skills) {
      if (ids?.length) throw new Error('agent skills require skills.root in musher.yaml');
      return;
    }
    if (!this.skillsPrepared) {
      this.planMounts(); // ensure the snapshot's host location is outside every writable mount
      this.skills.prepare(existsSync(sandboxLocation(this.opts.run).manifest));
      this.skillsPrepared = true;
    }
    return ids?.length ? this.skills.selection(ids) : undefined;
  }

  private checkActive(signal: AbortSignal): void {
    signal.throwIfAborted();
    if (this.closed) throw new Error('sbx runtime is detached');
  }

  private async wake(manifest: Manifest, signal: AbortSignal): Promise<string> {
    const sqlite = `/var/tmp/${manifest.name}-codex-sqlite`;
    if (manifest.mounts.some(({ path }) => beneath(sqlite, path) || beneath(path, sqlite)))
      throw new Error(`Codex SQLite directory ${sqlite} must be outside sandbox mounts`);
    const woken = await this.call(['exec', manifest.name, 'mkdir', '-p', '-m', '700', sqlite]);
    if (woken.code !== 0)
      throw new Error(`sbx could not start ${manifest.name}: ${diagnostic(woken.out, this.config.secrets)}`);
    this.checkActive(signal);
    return sqlite;
  }

  async command(cwd: string, env: Readonly<Record<string, string>>, signal: AbortSignal): Promise<Launch> {
    const { launch } = await this.launch(cwd, signal, { commandEnv: env });
    return launch;
  }

  async prepare(run: AgentRun, extra: RuntimeExtra = {}): Promise<PreparedRun> {
    const prepared = await this.launch(run.cwd, run.signal, { spec: run.spec, extra });
    return {
      ...prepared,
      instructions: [
        layerPreamble(run.spec.name),
        '# Environment\n\n' +
          'You share one Docker Sandbox with all agents of this run. Workspace paths match the host. ' +
          'Commands execute inside sbx, without a musher host command broker. ' +
          (run.spec.sandbox === 'read'
            ? 'Your task is read-only: do not change files. Shared mounts may be writable. '
            : '') +
          'Other agents may work concurrently; preserve their changes.',
        `# Your role: ${run.spec.name}\n\n${run.spec.prompt}`,
      ].join('\n\n'),
    };
  }

  private async launch(
    cwd: string,
    signal: AbortSignal,
    target: AgentTarget | { commandEnv: Readonly<Record<string, string>> },
  ): Promise<Pick<PreparedRun, 'launch' | 'skillPlugin'>> {
    this.checkActive(signal);
    const agent = 'spec' in target ? target : undefined;
    const env = launchEnvironment({
      shared: this.opts.env,
      plain: {
        ...(agent ? agent.extra.env : this.opts.env),
        ...this.config.env,
        ...(agent?.spec.sandbox === 'read' ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
      },
      byName: 'commandEnv' in target ? target.commandEnv : {},
      secrets: this.config.secrets,
      scenario: await this.opts.runtimeEnvironment?.(),
    });
    this.checkActive(signal);
    const skillPlugin = this.prepareSkills(agent?.spec.skills);
    this.ready ??= this.ensure().catch((error: unknown) => {
      this.ready = null;
      throw error;
    });
    const manifest = await this.ready;
    await this.opts.runtimeEnvironment?.(); // the scenario may have ended while the shared VM was starting
    this.checkActive(signal);

    const resolved = checkMounts(manifest.mounts, cwd, agent);
    const sqlite = await this.wake(manifest, signal);
    return {
      skillPlugin,
      launch: new SbxLaunch(
        manifest.name,
        this.config.binary,
        resolved,
        { ...env.plain, CODEX_SQLITE_HOME: sqlite },
        env.byName,
      ),
    };
  }

  async stop(): Promise<void> {
    this.closed = true;
    await this.ready?.catch(() => undefined);
  }

  private async ensure(): Promise<Manifest> {
    const { name, manifest: path } = sandboxLocation(this.opts.run);
    const template = this.config.template;
    if (template === null)
      throw new Error('runtime.sbx.template is required: choose an image containing both Claude and Codex');
    await checkSbxNetworkPolicy(this.call, this.config.secrets);
    const signature = createHash('sha256')
      .update(
        JSON.stringify({
          binary: this.config.binary,
          repo: resolvePath(this.opts.run.repo),
          mounts: this.config.mounts,
          template,
          shared: this.opts.shared,
          readonly: this.opts.readonly,
          skillsMount: this.skills?.mount,
          env: { ...this.opts.env, ...this.config.env },
          secrets: this.config.secrets,
        }),
      )
      .digest('hex');
    const listed = await this.call(['ls', '-q']);
    if (listed.code !== 0) throw new Error(`sbx list failed: ${diagnostic(listed.out, this.config.secrets)}`);
    const present = listed.out.split(/\s+/).includes(name);
    let saved = readManifest(path);
    if (saved && (saved.name !== name || saved.signature !== signature))
      throw new Error(
        `run sandbox configuration changed; restore its mounts, homes and template or start a new run (${name})`,
      );
    if (saved && !saved.common)
      throw new Error('this run owns a legacy single-provider sandbox; start a new run with runtime.sbx.template');
    if (present && saved === null)
      throw new Error(
        `sandbox ${name} already exists without musher ownership metadata; remove it explicitly before resuming`,
      );
    if (!saved) {
      for (const dir of [...(this.opts.shared ?? []), ...(this.opts.readonly ?? [])])
        mkdirSync(dir, { recursive: true });
      saved = {
        name,
        binary: this.config.binary,
        signature,
        agent: 'shell',
        common: true,
        template,
        mounts: this.planMounts(),
      };
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.tmp`, JSON.stringify(saved));
      renameSync(`${path}.tmp`, path);
    }
    if (present) return saved;
    const args = ['create', 'shell', '--name', name, '--no-progress', '--template', template];
    if (this.config.pull !== undefined) args.push('--pull', this.config.pull);
    const env = { ...gitIdentity(), ...this.opts.env, ...this.config.env };
    for (const [key, value] of Object.entries(env)) {
      if (this.config.secrets.includes(key)) throw new Error(`runtime.sbx.env must not override secret ${key}`);
      args.push('--env', `${key}=${value}`);
    }
    const primary = saved.mounts.find((mount) => !mount.readonly);
    if (primary === undefined) throw new Error('sbx requires at least one writable workspace mount');
    for (const mount of [primary, ...saved.mounts.filter((mount) => mount !== primary)])
      args.push(`${mount.path}${mount.readonly ? ':ro' : ''}`);
    const created = await this.call(args);
    if (created.code !== 0)
      throw new Error(`sbx create failed for ${name}: ${diagnostic(created.out, this.config.secrets)}`);
    return saved;
  }
}

/** The most specific mount determines access, including for nested read-only paths. */
function checkMounts(mounts: Manifest['mounts'], cwd: string, agent?: AgentTarget): string {
  const ordered = [...mounts].sort((a, b) => b.path.length - a.path.length);
  const allowed = (path: string, write: boolean) => {
    const resolved = resolvePath(path);
    const mount = ordered.find((mount) => beneath(resolved, mount.path));
    if (!mount || (write && mount.readonly))
      throw new Error(
        `run sandbox does not mount ${resolved}${write ? ' writable' : ''}; mount its parent in runtime.sbx.mounts before starting a new run`,
      );
    return resolved;
  };
  const write = agent?.spec.sandbox === 'write';
  const resolved = allowed(cwd, write);
  if (agent) {
    for (const path of gitLayout(resolved).gitDirs) allowed(path, write);
    for (const path of agent.extra.shared ?? []) allowed(path, true);
    for (const path of agent.extra.readonly ?? []) allowed(path, false);
  }
  return resolved;
}

async function changeRunSandbox(
  config: SbxConfig,
  run: Pick<RuntimeRun, 'id' | 'stateDir'>,
  action: 'stop' | 'remove',
  call?: SbxCall,
  assertOwned: () => void = () => undefined,
): Promise<void> {
  assertOwned();
  const location = sandboxLocation(run);
  const manifest = readManifest(location.manifest);
  if (manifest === null) {
    if (action === 'remove') rmSync(skillState(run), { recursive: true, force: true });
    return;
  }
  if (manifest.name !== location.name) throw new Error('run sandbox ownership metadata does not match');
  const cli = call ?? sbxCli(manifest.binary || config.binary);
  const listed = await cli(['ls', '-q']);
  if (listed.code !== 0) throw new Error(`sbx list failed: ${diagnostic(listed.out, config.secrets)}`);
  assertOwned();
  if (listed.out.split(/\s+/).includes(location.name)) {
    const changed = await cli(action === 'stop' ? ['stop', location.name] : ['rm', '--force', location.name]);
    if (changed.code !== 0)
      throw new Error(`sbx ${action} failed for ${location.name}: ${diagnostic(changed.out, config.secrets)}`);
  }
  assertOwned();
  if (action === 'remove') {
    rmSync(skillState(run), { recursive: true, force: true });
    rmSync(location.manifest);
  }
}

export async function stopRunSandbox(
  config: SbxConfig,
  run: Pick<RuntimeRun, 'id' | 'stateDir'>,
  call?: SbxCall,
  assertOwned?: () => void,
): Promise<void> {
  await changeRunSandbox(config, run, 'stop', call, assertOwned);
}

export async function removeRunSandbox(
  config: SbxConfig,
  run: Pick<RuntimeRun, 'id' | 'stateDir'>,
  call?: SbxCall,
  assertOwned?: () => void,
): Promise<void> {
  await changeRunSandbox(config, run, 'remove', call, assertOwned);
}

/** The host user's git identity: a conflict resolver commits inside, where ~/.gitconfig isn't mounted. */
function gitIdentity(): Record<string, string> {
  const env: Record<string, string> = {};
  const keys: [string, string[]][] = [
    ['user.name', ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']],
    ['user.email', ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']],
  ];
  for (const [key, names] of keys) {
    const done = spawnSync('git', ['config', '--global', key], { encoding: 'utf8', timeout: 5_000 });
    const value = done.error === undefined ? (done.stdout ?? '').trim() : '';
    if (value) for (const name of names) env[name] = value;
  }
  return env;
}
