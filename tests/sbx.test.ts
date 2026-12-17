import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test } from 'bun:test';
import { create } from '@bufbuild/protobuf';
import { MusherConfig, resolveConfig, SbxConfig } from '../src/config/model.ts';
import { settingsOf } from '../src/config/settings.ts';
import { deferred } from '../src/core/queue.ts';
import type { RuntimeEnvironment } from '../src/core/runtime_environment.ts';
import { doctor } from '../src/engine/doctor.ts';
import { execHost } from '../src/engine/exec.ts';
import { Runners } from '../src/engine/runners.ts';
import type { AgentProvider, AgentRun } from '../src/provider/base.ts';
import { DryRunProvider } from '../src/provider/dry_run.ts';
import { RuntimeRouter } from '../src/runtime/router.ts';
import {
  removeRunSandbox,
  sandboxLocation,
  sbxCli,
  SbxRuntime,
  stopRunSandbox,
  type SbxCall,
} from '../src/runtime/sbx.ts';
import { DescribeResponseSchema, RunResponseSchema } from '../src/scenario/protocol.ts';
import type { ScenarioPeer } from '../src/scenario/session.ts';
import { agentRun, agentSpec } from './containers.ts';
import { tempDir } from './toy.ts';

function fixture() {
  const dir = tempDir();
  const repo = join(dir, 'repos');
  mkdirSync(repo);
  const run = { id: 'run-1', stateDir: join(dir, 'state'), repo };
  const calls: string[][] = [];
  const names = new Set<string>();
  const call: SbxCall = async (args) => {
    calls.push([...args]);
    if (args[0] === 'ls') return { code: 0, out: [...names].join('\n') };
    if (args[0] === 'create') names.add(args[args.indexOf('--name') + 1]!);
    if (args[0] === 'rm') names.delete(args.at(-1)!);
    return { code: 0, out: '' };
  };
  const config = SbxConfig.parse({
    template: 'common-tools',
    pull: 'never',
    secrets: [],
  });
  const opts = {
    run,
    shared: [join(dir, 'claude'), join(dir, 'codex')],
    readonly: [join(dir, 'attachments')],
    env: { CODEX_HOME: join(dir, 'codex') },
  };
  return { dir, repo, run, calls, names, call, config, opts };
}

function isWake(args: readonly string[]): boolean {
  return args[0] === 'exec' && args[2] === 'mkdir';
}

test('sbx CLI calls end when the command exceeds its deadline', async () => {
  const timed = await sbxCli('/bin/sh', 20)(['-c', 'sleep 2']);
  expect(timed.code).toBe(124);
  expect(timed.out).toContain('timed out');
});

test('one sandbox is created for parallel providers and later turns, with writable repositories and all shared homes', async () => {
  const f = fixture();
  const creating = deferred<{ code: number; out: string }>();
  const started = deferred<void>();
  const call: SbxCall = async (args) => {
    if (args[0] === 'create') {
      started.resolve();
      await creating.promise;
    }
    return f.call(args);
  };
  const runtime = new SbxRuntime(f.config, f.opts, call);
  await runtime.start();
  const first = runtime.prepare(agentRun(agentSpec('read'), f.repo));
  await started.promise;
  const second = runtime.prepare(agentRun(agentSpec('write', { provider: 'openai' }), f.repo));
  creating.resolve({ code: 0, out: '' });
  const [reader, writer] = await Promise.all([first, second]);
  const resumed = await runtime.prepare({ ...agentRun(agentSpec(), f.repo), resume: 'session-1' });
  expect(new Set([reader.launch.name, writer.launch.name, resumed.launch.name]).size).toBe(1);
  const creates = f.calls.filter((args) => args[0] === 'create');
  expect(creates).toHaveLength(1);
  expect(f.calls.filter((args) => args[0] === 'policy')).toHaveLength(1);
  expect(creates[0]?.slice(0, 2)).toEqual(['create', 'shell']);
  expect(creates[0]?.slice(creates[0].indexOf('--template'), creates[0].indexOf('--template') + 2)).toEqual([
    '--template',
    'common-tools',
  ]);
  expect(creates[0]).toContain(f.repo);
  expect(creates[0]).not.toContain(`${f.repo}:ro`);
  expect(creates[0]).toContain(join(f.dir, 'claude'));
  expect(creates[0]).toContain(join(f.dir, 'codex'));
  expect(creates[0]).toContain(`${join(f.dir, 'attachments')}:ro`);
  expect(creates[0]?.slice(creates[0].indexOf('--pull'), creates[0].indexOf('--pull') + 2)).toEqual([
    '--pull',
    'never',
  ]);
  expect(writer.launch.argv(['codex', 'app-server'])).toEqual([
    'sbx',
    'exec',
    '--no-progress',
    '-i',
    '-w',
    f.repo,
    '--env',
    `CODEX_SQLITE_HOME=/var/tmp/${writer.launch.name}-codex-sqlite`,
    writer.launch.name,
    'codex',
    'app-server',
  ]);
  expect(reader.launch.argv(['claude', '--print'])).toContain(reader.launch.name);
  expect(reader.launch.argv(['claude', '--print']).slice(-2)).toEqual(['claude', '--print']);
  expect(reader.instructions).toContain('Shared mounts may be writable');
  await runtime.stop();
  expect(f.names.size).toBe(1);
  expect(f.calls.some((args) => args[0] === 'rm' || args[0] === 'stop')).toBe(false);
});

test('sandbox create puts a writable workspace before shallow read-only files and preserves nested read-only mounts', async () => {
  const f = fixture();
  const gitconfig = join(f.dir, '.gitconfig');
  const workspace = join(f.dir, 'git', 'workspace');
  const nested = join(workspace, 'credentials');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(gitconfig, '');
  writeFileSync(nested, '');
  const config = SbxConfig.parse({
    ...f.config,
    mounts: [
      { path: gitconfig, mode: 'ro' },
      { path: workspace, mode: 'rw' },
      { path: nested, mode: 'ro' },
    ],
  });
  const opts = { run: { ...f.run, repo: workspace } };
  const first = new SbxRuntime(config, opts, f.call);
  await first.command(workspace, {}, new AbortController().signal);
  const manifest = readFileSync(sandboxLocation(f.run).manifest, 'utf8');
  expect(JSON.parse(manifest).mounts).toEqual([
    { path: gitconfig, readonly: true },
    { path: workspace, readonly: false },
    { path: nested, readonly: true },
  ]);
  await first.stop();
  f.names.clear();
  const resumed = new SbxRuntime(config, opts, f.call);
  await resumed.command(workspace, {}, new AbortController().signal);
  const creates = f.calls.filter((args) => args[0] === 'create');
  expect(creates).toHaveLength(2);
  for (const create of creates) {
    expect(create.slice(-3)).toEqual([workspace, `${gitconfig}:ro`, `${nested}:ro`]);
    expect(create).not.toContain(gitconfig);
    expect(create).not.toContain(nested);
  }
  expect(readFileSync(sandboxLocation(f.run).manifest, 'utf8')).toBe(manifest);
  await resumed.stop();
});

test('sandbox command creates the run VM without an agent and keeps command env out of sbx argv', async () => {
  const f = fixture();
  const runtime = new SbxRuntime(f.config, f.opts, f.call);
  const signal = new AbortController().signal;
  const launch = await runtime.command(f.repo, { KUBECONFIG: 'private-value' }, signal);
  expect(f.calls.filter((args) => args[0] === 'create')).toHaveLength(1);
  expect(launch.argv(['tool', 'version'])).toContain('--env');
  expect(launch.argv(['tool', 'version'])).toContain('KUBECONFIG');
  expect(launch.argv(['tool', 'version']).join(' ')).not.toContain('private-value');
  expect(launch.env.KUBECONFIG).toBe('private-value');
  expect(launch.argv(['tool', 'version']).slice(-2)).toEqual(['tool', 'version']);
  await runtime.prepare(agentRun(agentSpec(), f.repo));
  expect(f.calls.filter((args) => args[0] === 'create')).toHaveLength(1);
  await expect(runtime.command(join(f.dir, 'unmounted'), {}, signal)).rejects.toThrow('mount its parent');
});

test('commands and agents wake an idle VM separately and suppress launcher progress on the real exec', async () => {
  const f = fixture();
  let wakeFails = false;
  const runtime = new SbxRuntime(f.config, f.opts, async (args) => {
    const result = await f.call(args);
    if (!isWake(args)) return result;
    return wakeFails ? { code: 125, out: 'sandbox is gone' } : { code: 0, out: `✓ sandbox ${args[1]} — started` };
  });
  const signal = new AbortController().signal;
  const first = await runtime.command(f.repo, {}, signal);
  const agent = agentRun(agentSpec(), f.repo);
  const prepared = await runtime.prepare(agent);
  const second = await runtime.command(f.repo, {}, signal);
  const wake = ['exec', first.name, 'mkdir', '-p', '-m', '700', `/var/tmp/${first.name}-codex-sqlite`];
  expect(f.calls.filter(isWake)).toEqual([wake, wake, wake]);
  for (const launch of [first, prepared.launch, second]) {
    const argv = launch.argv(['printf', '✓ guest output']);
    expect(argv).toContain('--no-progress');
    expect(argv.slice(-2)).toEqual(['printf', '✓ guest output']);
  }
  wakeFails = true;
  const message = `sbx could not start ${first.name}: sandbox is gone`;
  await expect(runtime.command(f.repo, {}, signal)).rejects.toThrow(message);
  await expect(runtime.prepare(agent)).rejects.toThrow(message);
});

test('sandbox progress cannot leak into JSON while normal guest stdout and stderr survive', async () => {
  const f = fixture();
  const binary = join(f.dir, 'sbx');
  writeFileSync(
    binary,
    `#!/bin/sh
set -eu
[ "$1" = exec ] || exit 0
shift
if [ "$1" != --no-progress ]; then
  echo "✓ sandbox $1 — started" >&2
  exit 0
fi
while [ "$1" != "${sandboxLocation(f.run).name}" ]; do shift; done
shift
exec "$@"
`,
    { mode: 0o755 },
  );
  const runtime = new SbxRuntime({ ...f.config, binary }, f.opts);
  const exec = async (script: string) => {
    const launch = await runtime.command(f.repo, {}, new AbortController().signal);
    return execHost(launch.argv(['/bin/sh', '-c', script]), { cwd: f.repo, env: {}, timeout: 5 });
  };
  const json = await exec(`echo '{"ok":true}'`);
  expect(JSON.parse(json.output)).toEqual({ ok: true });
  const result = await exec('echo "✓ guest"; echo "guest warning" >&2');
  expect(result.output).toContain('✓ guest');
  expect(result.output).toContain('guest warning');
  expect(result.output).not.toContain('sandbox');
});

test('parallel runs share the Codex login but isolate SQLite in their VMs across stop and resume', async () => {
  const f = fixture();
  const other = { ...f.run, id: 'run-2' };
  const first = new SbxRuntime(f.config, f.opts, f.call);
  const second = new SbxRuntime(f.config, { ...f.opts, run: other }, f.call);
  const agent = agentRun(agentSpec('read', { provider: 'openai' }), f.repo);
  const [a, b] = await Promise.all([first.prepare(agent, f.opts), second.prepare(agent, f.opts)]);
  const key = (name: string) => `CODEX_SQLITE_HOME=/var/tmp/${name}-codex-sqlite`;
  expect(a.launch.name).not.toBe(b.launch.name);
  for (const launch of [a.launch, b.launch]) {
    const args = launch.argv(['codex']);
    expect(args).toContain(`CODEX_HOME=${f.opts.env.CODEX_HOME}`);
    expect(args.filter((arg) => arg.startsWith('CODEX_SQLITE_HOME='))).toEqual([key(launch.name)]);
  }
  const manifest = sandboxLocation(f.run).manifest;
  const saved = readFileSync(manifest, 'utf8');
  expect(saved).not.toContain('codex-sqlite');
  await first.stop();
  await stopRunSandbox(f.config, f.run, f.call);
  const resumed = new SbxRuntime(f.config, f.opts, f.call);
  const command = await resumed.command(f.repo, {}, agent.signal);
  expect(command.argv(['codex'])).toContain(key(a.launch.name));
  expect(readFileSync(manifest, 'utf8')).toBe(saved);
  await removeRunSandbox(f.config, f.run, f.call);
  expect([...f.names]).toEqual([b.launch.name]);
});

test('the run SQLite directory cannot be redirected by a command, secrets or a mount', async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  const env = { CODEX_SQLITE_HOME: '/shared' };
  const runtime = new SbxRuntime(f.config, f.opts, f.call);
  await expect(runtime.command(f.repo, env, signal)).rejects.toThrow('CODEX_SQLITE_HOME is reserved');
  const overlay = new SbxRuntime(
    f.config,
    { ...f.opts, runtimeEnvironment: async () => ({ env: {}, secret: env }) },
    f.call,
  );
  await expect(overlay.prepare(agentRun(agentSpec(), f.repo))).rejects.toThrow('CODEX_SQLITE_HOME is reserved');
  expect(f.calls).toEqual([]);
  const mounted = new SbxRuntime({ ...f.config, mounts: [{ path: '/', mode: 'rw' }] }, f.opts, f.call);
  await expect(mounted.command(f.repo, {}, signal)).rejects.toThrow('must be outside sandbox mounts');
});

test('sandbox commands pass configured secrets by name and keep values out of sbx argv', async () => {
  const f = fixture();
  const key = 'MUSHER_TEST_EXEC_SECRET';
  const before = process.env[key];
  process.env[key] = 'fixture-private-token';
  try {
    const config = SbxConfig.parse({ ...f.config, secrets: [key] });
    const runtime = new SbxRuntime(config, f.opts, f.call);
    const launch = await runtime.command(f.repo, { MINE: 'fixture-value' }, new AbortController().signal);
    const argv = launch.argv(['true']);
    expect(argv).toContain(key);
    expect(argv).toContain('MINE');
    expect(argv.join(' ')).not.toContain('fixture-private-token');
    expect(argv.join(' ')).not.toContain('fixture-value');
    expect(launch.env).toMatchObject({ [key]: 'fixture-private-token', MINE: 'fixture-value' });
    await expect(runtime.command(f.repo, { [key]: 'override' }, new AbortController().signal)).rejects.toThrow(
      'must not override secret',
    );
  } finally {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  }
});

test('aborting while sbx is created prevents the sandbox command from launching', async () => {
  const f = fixture();
  const started = deferred<void>();
  const creating = deferred<void>();
  const call: SbxCall = async (args) => {
    if (args[0] === 'create') {
      started.resolve();
      await creating.promise;
    }
    return f.call(args);
  };
  const runtime = new SbxRuntime(f.config, f.opts, call);
  const controller = new AbortController();
  const command = runtime.command(f.repo, {}, controller.signal);
  await started.promise;
  controller.abort(new Error('stopped'));
  creating.resolve();
  await expect(command).rejects.toThrow('stopped');
});

test('resume in a new runtime reuses the same sandbox and cleanup removes only that run', async () => {
  const f = fixture();
  const runtime = new SbxRuntime(f.config, f.opts, f.call);
  const first = await runtime.prepare(agentRun(agentSpec(), f.repo));
  await runtime.stop();
  const next = new SbxRuntime(f.config, f.opts, f.call);
  const resumed = await next.prepare(agentRun(agentSpec('write', { provider: 'openai' }), f.repo));
  expect(resumed.launch.name).toBe(first.launch.name);
  expect(f.calls.filter((args) => args[0] === 'create')).toHaveLength(1);
  f.names.add('unrelated-sandbox');
  await next.stop();
  await removeRunSandbox(f.config, f.run, f.call);
  await removeRunSandbox(f.config, f.run, f.call);
  expect([...f.names]).toEqual(['unrelated-sandbox']);
  expect(f.calls.filter((args) => args[0] === 'rm')).toEqual([['rm', '--force', first.launch.name]]);
  expect(sandboxLocation({ ...f.run, id: 'run-2' }).name).not.toBe(first.launch.name);
});

test('cancel during shared sandbox creation never launches a late provider and keeps VM for resume', async () => {
  const f = fixture();
  const started = deferred<void>();
  const creating = deferred<void>();
  const calls: string[][] = [];
  const sbxCall: SbxCall = async (args) => {
    calls.push([...args]);
    if (args[0] === 'create') {
      started.resolve();
      await creating.promise;
    }
    return f.call(args);
  };
  const config = resolveConfig(
    MusherConfig.parse({
      runtime: { sbx: { template: 'common-tools', secrets: [], claude_home: join(f.dir, 'claude') } },
      providers: { openai: { home: join(f.dir, 'codex') } },
    }),
    f.dir,
  );
  const runs: AgentRun[] = [];
  const provider: AgentProvider = {
    start: (run) => {
      runs.push(run);
      throw new Error('must not start');
    },
  };
  const router = RuntimeRouter.fromSettings(settingsOf(config), {
    run: f.run,
    providers: () => provider,
    sbxCall,
  });
  const session = router.provider('anthropic').start(agentRun(agentSpec(), f.repo));
  await started.promise;
  expect(calls.find((args) => args[0] === 'create')).not.toContain('--pull');
  await session.interrupt();
  await expect(session.result).rejects.toThrow('aborted before agent launch');
  creating.resolve();
  await router.close();
  expect(runs).toEqual([]);
  expect(f.names.size).toBe(1);
  expect(calls.some((args) => args[0] === 'rm')).toBe(false);
  await removeRunSandbox(config.runtime.sbx, f.run, sbxCall);
});

test('late workspaces outside known mounts and changed templates fail clearly', async () => {
  const f = fixture();
  const runtime = new SbxRuntime(f.config, f.opts, f.call);
  await runtime.prepare(agentRun(agentSpec(), f.repo));
  const late = join(f.dir, 'another-repo');
  mkdirSync(late);
  await expect(runtime.prepare(agentRun(agentSpec('write'), late))).rejects.toThrow('mount its parent');
  const covered = join(f.repo, 'created-later');
  mkdirSync(covered);
  await runtime.prepare(agentRun(agentSpec('write'), covered));
  const changed = new SbxRuntime({ ...f.config, mounts: [{ path: late, mode: 'rw' }] }, f.opts, f.call);
  await expect(changed.prepare(agentRun(agentSpec(), f.repo))).rejects.toThrow('configuration changed');
  const different = new SbxRuntime({ ...f.config, template: 'updated-tools' }, f.opts, f.call);
  await expect(different.prepare(agentRun(agentSpec(), f.repo))).rejects.toThrow('configuration changed');
});

test('missing template fails before creating a sandbox for either provider', async () => {
  for (const provider of ['anthropic', 'openai'] as const) {
    const f = fixture();
    const runtime = new SbxRuntime({ ...f.config, template: null }, f.opts, f.call);
    await expect(runtime.prepare(agentRun(agentSpec('write', { provider }), f.repo))).rejects.toThrow(
      'runtime.sbx.template is required',
    );
    expect(f.calls).toEqual([]);
    expect(existsSync(sandboxLocation(f.run).manifest)).toBe(false);
  }
});

test('cleanup failures retain ownership metadata for a later discard retry', async () => {
  const f = fixture();
  await new SbxRuntime(f.config, f.opts, f.call).prepare(agentRun(agentSpec(), f.repo));
  await expect(
    removeRunSandbox(f.config, f.run, async (args) => (args[0] === 'rm' ? { code: 1, out: 'busy' } : f.call(args))),
  ).rejects.toThrow('remove failed');
  await removeRunSandbox(f.config, f.run, f.call);
  expect(f.names.size).toBe(0);
});

test('run stop preserves VM and manifest, and is idempotent after external VM removal', async () => {
  const f = fixture();
  const prepared = await new SbxRuntime(f.config, f.opts, f.call).prepare(agentRun(agentSpec(), f.repo));
  await stopRunSandbox(f.config, f.run, f.call);
  expect(f.calls.filter((args) => args[0] === 'stop')).toEqual([['stop', prepared.launch.name]]);
  expect(f.names.has(prepared.launch.name)).toBe(true);
  expect(existsSync(sandboxLocation(f.run).manifest)).toBe(true);
  await new SbxRuntime(f.config, f.opts, f.call).prepare(agentRun(agentSpec(), f.repo));
  expect(f.calls.filter((args) => args[0] === 'create')).toHaveLength(1);
  f.names.delete(prepared.launch.name);
  await stopRunSandbox(f.config, f.run, f.call);
  expect(f.calls.filter((args) => args[0] === 'stop')).toHaveLength(1);
  expect(existsSync(sandboxLocation(f.run).manifest)).toBe(true);
});

test('stop errors are reported and lease loss after list prevents stop or remove', async () => {
  const f = fixture();
  await new SbxRuntime(f.config, f.opts, f.call).prepare(agentRun(agentSpec(), f.repo));
  await expect(
    stopRunSandbox(f.config, f.run, async (args) => (args[0] === 'stop' ? { code: 1, out: 'busy' } : f.call(args))),
  ).rejects.toThrow('sbx stop failed');
  await expect(stopRunSandbox(f.config, f.run, async () => ({ code: 1, out: 'offline' }))).rejects.toThrow(
    'sbx list failed',
  );
  for (const action of [stopRunSandbox, removeRunSandbox]) {
    let owned = true;
    const before = f.calls.length;
    await expect(
      action(
        f.config,
        f.run,
        async (args) => {
          const result = await f.call(args);
          owned = false;
          return result;
        },
        () => {
          if (!owned) throw new Error('lease lost');
        },
      ),
    ).rejects.toThrow('lease lost');
    expect(f.calls.slice(before).map((args) => args[0])).toEqual(['ls']);
  }
  expect(existsSync(sandboxLocation(f.run).manifest)).toBe(true);
});

test('configured secrets refresh and clear on reused VM exec without persisting values at create', async () => {
  const f = fixture();
  const key = 'MUSHER_SBX_TEST_TOKEN';
  const before = process.env[key];
  const config = { ...f.config, secrets: [key] };
  try {
    process.env[key] = 'initial-test-value';
    const runtime = new SbxRuntime(config, f.opts, f.call);
    const first = await runtime.prepare(agentRun(agentSpec(), f.repo));
    expect(first.launch.env[key]).toBe('initial-test-value');
    expect(first.launch.argv(['claude'])).toContain(key);
    expect(first.launch.argv(['claude']).join(' ')).not.toContain('initial-test-value');
    expect(f.calls.find((args) => args[0] === 'create')).not.toContain(key);
    await runtime.stop();
    process.env[key] = 'updated-test-value';
    const resumed = new SbxRuntime(config, f.opts, f.call);
    const updated = await resumed.prepare(agentRun(agentSpec(), f.repo));
    expect(updated.launch.name).toBe(first.launch.name);
    expect(updated.launch.env[key]).toBe('updated-test-value');
    expect(updated.launch.argv(['claude']).join(' ')).not.toContain('updated-test-value');
    delete process.env[key];
    const cleared = await resumed.prepare(agentRun(agentSpec(), f.repo));
    expect(cleared.launch.env[key]).toBe('');
    const argv = cleared.launch.argv(['claude']);
    expect(argv.slice(argv.indexOf(key) - 1, argv.indexOf(key) + 1)).toEqual(['--env', key]);
    expect(f.calls.filter((args) => args[0] === 'create')).toHaveLength(1);
  } finally {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  }
});

test('an absent VM with older common-provider metadata is recreated as shell without changing metadata', async () => {
  const f = fixture();
  const first = await new SbxRuntime(f.config, f.opts, f.call).prepare(agentRun(agentSpec(), f.repo));
  const path = sandboxLocation(f.run).manifest;
  const old = readFileSync(path, 'utf8').replace('"agent":"shell"', '"agent":"claude"');
  writeFileSync(path, old);
  f.names.delete(first.launch.name);
  await new SbxRuntime(f.config, f.opts, f.call).prepare(agentRun(agentSpec(), f.repo));
  expect(f.calls.filter((args) => args[0] === 'create').map((args) => args.slice(0, 2))).toEqual([
    ['create', 'shell'],
    ['create', 'shell'],
  ]);
  expect(readFileSync(path, 'utf8')).toBe(old);
});

test('create errors keep the bounded actionable tail and redact configured secret values', async () => {
  const f = fixture();
  const key = 'MUSHER_SBX_DIAGNOSTIC_TOKEN';
  const before = process.env[key];
  process.env[key] = 'diagnostic-secret-value';
  try {
    const runtime = new SbxRuntime({ ...f.config, secrets: [key] }, f.opts, async (args) =>
      args[0] === 'create'
        ? {
            code: 1,
            out: `${'template warning\n'.repeat(300)}diagnostic-secret-value\nerror: failed to apply kit to sandbox`,
          }
        : f.call(args),
    );
    let detail = '';
    try {
      await runtime.prepare(agentRun(agentSpec(), f.repo));
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    expect(detail).toContain('failed to apply kit to sandbox');
    expect(detail).toContain('<REDACTED>');
    expect(detail).not.toContain('diagnostic-secret-value');
    expect(detail.length).toBeLessThan(2100);
  } finally {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  }
});

test('legacy single-provider metadata is refused for execution but still permits owned cleanup', async () => {
  const f = fixture();
  const first = await new SbxRuntime(f.config, f.opts, f.call).prepare(agentRun(agentSpec(), f.repo));
  const path = sandboxLocation(f.run).manifest;
  const legacy = readFileSync(path, 'utf8')
    .replace('"common":true', '"common":false')
    .replace('"agent":"shell"', '"agent":"claude"');
  writeFileSync(path, legacy);
  const resumed = new SbxRuntime(f.config, f.opts, f.call);
  await expect(resumed.prepare(agentRun(agentSpec(), f.repo))).rejects.toThrow('legacy single-provider sandbox');
  expect(readFileSync(path, 'utf8')).toBe(legacy);
  await stopRunSandbox(f.config, f.run, f.call);
  await removeRunSandbox(f.config, f.run, f.call);
  expect(f.names.has(first.launch.name)).toBe(false);
  expect(existsSync(path)).toBe(false);
});

test('uninitialized network policy prevents either provider from launching and preserves the sbx diagnostic', async () => {
  for (const provider of ['anthropic', 'openai'] as const) {
    const f = fixture();
    const config = resolveConfig(
      MusherConfig.parse({
        runtime: { sbx: { template: 'common-tools', secrets: [], claude_home: join(f.dir, 'claude') } },
        providers: { openai: { home: join(f.dir, 'codex') } },
      }),
      f.dir,
    );
    const starts: AgentRun[] = [];
    const router = RuntimeRouter.fromSettings(settingsOf(config), {
      run: f.run,
      providers: () => ({
        start: (run) => {
          starts.push(run);
          throw new Error('must not start');
        },
      }),
      sbxCall: async (args) => {
        await f.call(args);
        return args[0] === 'policy'
          ? {
              code: 1,
              out: 'error: global network policy has not been initialized\ntry: sbx policy init <allow-all|balanced|deny-all>',
            }
          : { code: 0, out: '' };
      },
    });
    try {
      const session = router.provider(provider).start(agentRun(agentSpec('read', { provider }), f.repo));
      await expect(session.result).rejects.toThrow(
        'sbx network policy check failed: error: global network policy has not been initialized\ntry: sbx policy init <allow-all|balanced|deny-all>',
      );
      expect(starts).toEqual([]);
      expect(f.calls).toEqual([['version'], ['policy', 'inspect', 'local-policy', '--json']]);
      expect(existsSync(sandboxLocation(f.run).manifest)).toBe(false);
    } finally {
      await router.close();
    }
  }
});

test('resuming checks policy again, preserves the saved sandbox on failure, and retries after policy recovery', async () => {
  const f = fixture();
  await new SbxRuntime(f.config, f.opts, f.call).prepare(agentRun(agentSpec(), f.repo));
  const { name, manifest: path } = sandboxLocation(f.run);
  const wake = ['exec', name, 'mkdir', '-p', '-m', '700', `/var/tmp/${name}-codex-sqlite`];
  const execs = (from: number) => f.calls.slice(from).filter((args) => args[0] === 'exec');
  expect(execs(0)).toEqual([wake]);
  const manifest = readFileSync(path, 'utf8');
  let initialized = false;
  const runtime = new SbxRuntime(f.config, f.opts, async (args) => {
    const result = await f.call(args);
    return args[0] === 'policy' && !initialized
      ? { code: 1, out: 'global network policy has not been initialized' }
      : result;
  });
  const beforeFailure = f.calls.length;
  await expect(runtime.prepare(agentRun(agentSpec(), f.repo))).rejects.toThrow('global network policy');
  expect(readFileSync(path, 'utf8')).toBe(manifest);
  expect(f.names.has(name)).toBe(true);
  expect(execs(beforeFailure)).toEqual([]);
  const beforeRecovery = f.calls.length;
  initialized = true;
  await runtime.prepare(agentRun(agentSpec(), f.repo));
  await runtime.prepare(agentRun(agentSpec('write', { provider: 'openai' }), f.repo));
  expect(f.calls.filter((args) => args[0] === 'policy')).toHaveLength(3);
  expect(f.calls.filter((args) => args[0] === 'create')).toHaveLength(1);
  expect(execs(beforeRecovery)).toEqual([wake, wake]);
  expect(f.calls.some((args) => ['stop', 'rm'].includes(args[0]!))).toBe(false);
});

test('policy diagnostics are bounded and redact configured secrets before reaching the caller', async () => {
  const f = fixture();
  const key = 'MUSHER_SBX_POLICY_TOKEN';
  const before = process.env[key];
  process.env[key] = 'policy-secret-value';
  try {
    const runtime = new SbxRuntime({ ...f.config, secrets: [key] }, f.opts, async () => ({
      code: 1,
      out: `${'warning\n'.repeat(400)}policy-secret-value\nerror: global network policy has not been initialized`,
    }));
    let detail = '';
    try {
      await runtime.prepare(agentRun(agentSpec(), f.repo));
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    expect(detail).toContain('global network policy has not been initialized');
    expect(detail).toContain('<REDACTED>');
    expect(detail).not.toContain('policy-secret-value');
    expect(detail.length).toBeLessThan(2100);
  } finally {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  }
});

test('doctor checks network policy only after sbx is available and reports its actual failure', async () => {
  const f = fixture();
  const config = resolveConfig(MusherConfig.parse({}), f.dir);
  for (const available of [true, false]) {
    const calls: string[][] = [];
    const rows = Object.fromEntries(
      (
        await doctor(settingsOf(config), {
          sbxCall: async (args) => {
            calls.push([...args]);
            return args[0] === 'version'
              ? { code: available ? 0 : 127, out: available ? 'sbx 0.50.0' : 'sbx not found' }
              : { code: 1, out: 'global network policy has not been initialized' };
          },
        })
      ).map((row) => [row.check, row]),
    );
    expect(rows.sbx?.ok).toBe(available);
    if (available) {
      expect(rows['sbx network policy']).toMatchObject({
        ok: false,
        detail: 'sbx network policy check failed: global network policy has not been initialized',
      });
      expect(calls).toEqual([['version'], ['policy', 'inspect', 'local-policy', '--json']]);
    } else {
      expect(rows['sbx network policy']).toBeUndefined();
      expect(rows['sbx launch prerequisites']).toBeUndefined();
      expect(calls).toEqual([['version']]);
    }
  }
});

function doctorScenario(runtime: RuntimeEnvironment): ScenarioPeer & {
  received: string[];
  descriptions: number;
  closed: boolean;
} {
  const received: string[] = [];
  return {
    alive: true,
    received,
    descriptions: 0,
    closed: false,
    open: async () => undefined,
    async describe() {
      this.descriptions++;
      return create(DescribeResponseSchema, { defaultFlow: 'main', flows: [{ name: 'main' }] });
    },
    async *run(requests) {
      for await (const request of requests) {
        const kind = request.kind?.case;
        received.push(String(kind));
        if (kind !== 'open') continue;
        yield create(RunResponseSchema, { kind: { case: 'runtime', value: runtime } });
        yield create(RunResponseSchema, {
          kind: { case: 'action', value: { action: { case: 'say', value: { text: 'must not run in doctor' } } } },
        });
      }
    },
    stop: () => undefined,
    async close() {
      this.closed = true;
    },
  };
}

test('doctor --scenario stops after Describe even when Claude is configured', async () => {
  const f = fixture();
  const config = resolveConfig(MusherConfig.parse({ providers: { anthropic: {} }, runtime: { sbx: f.config } }), f.dir);
  const peer = doctorScenario({ env: {}, secret: {} });
  const rows = await doctor(settingsOf(config), { scenarioOnly: true, connectScenario: () => peer, sbxCall: f.call });
  expect(rows).toEqual([expect.objectContaining({ check: 'scenario', ok: true, flows: ['main'] })]);
  expect(peer).toMatchObject({ descriptions: 1, received: [], closed: true });
  expect(f.calls).toEqual([]);
});

test('doctor validates the default flow even when sbx is unavailable', async () => {
  const f = fixture();
  const config = resolveConfig(MusherConfig.parse({ scenario: { command: ['fixture'] } }), f.dir);
  for (const scenarioOnly of [false, true]) {
    const peer = doctorScenario({ env: {}, secret: {} });
    peer.describe = async () => create(DescribeResponseSchema, { defaultFlow: 'missing', flows: [{ name: 'main' }] });
    const result = doctor(settingsOf(config), {
      scenarioOnly,
      connectScenario: () => peer,
      sbxCall: async () => ({ code: 127, out: 'sbx unavailable' }),
    });
    if (scenarioOnly) {
      await expect(result).rejects.toThrow('default flow "missing"');
    } else {
      const rows = await result;
      expect(rows.find(({ check }) => check === 'scenario')?.ok).toBe(false);
      expect(rows.find(({ check }) => check === 'sbx')?.ok).toBe(false);
    }
    expect(peer.closed).toBe(true);
    expect(peer.received).toEqual([]);
  }
});

test('a failed Describe leaves other checks available without falling back to host credentials', async () => {
  const f = fixture();
  const config = resolveConfig(MusherConfig.parse({ providers: { anthropic: {} }, runtime: { sbx: f.config } }), f.dir);
  const peer = doctorScenario({ env: {}, secret: {} });
  peer.describe = async () => {
    throw new Error('private-diagnostic');
  };
  const rows = await doctor(settingsOf(config), { connectScenario: () => peer, sbxCall: f.call });
  expect(rows.find(({ check }) => check === 'scenario')?.ok).toBe(false);
  expect(rows.find(({ check }) => check === 'sbx network policy')?.ok).toBe(true);
  expect(rows.find(({ check }) => check === 'plugins')?.ok).toBe(true);
  expect(rows.find(({ check }) => check === 'claude login')?.checked).toBe(false);
  expect(JSON.stringify(rows)).not.toContain('private-diagnostic');
  expect(peer.closed).toBe(true);
  expect(peer.received).toEqual([]);
  expect(f.calls.some(([name]) => name === 'create')).toBe(false);
});

test('agents, commands and doctor reject plain Claude credentials even with an empty secrets list', async () => {
  for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    for (const source of ['config', 'scenario']) {
      const f = fixture();
      const token = 'private-test-credential';
      const env = { [key]: token };
      const sbx = { ...f.config, env: source === 'config' ? env : {} };
      const overlay = { env: source === 'scenario' ? env : {}, secret: {} };
      const runtime = new SbxRuntime(sbx, { ...f.opts, runtimeEnvironment: async () => overlay }, f.call);
      const message = 'Claude credentials must be supplied as secrets';
      await expect(runtime.command(f.repo, {}, new AbortController().signal)).rejects.toThrow(message);
      await expect(runtime.prepare(agentRun(agentSpec(), f.repo))).rejects.toThrow(message);
      await runtime.stop();
      expect(f.calls).toEqual([]);

      const config = resolveConfig(MusherConfig.parse({ providers: { anthropic: {} }, runtime: { sbx } }), f.dir);
      const rows = await doctor(settingsOf(config, {}, f.run.stateDir), {
        connectScenario: () => doctorScenario(overlay),
        sbxCall: f.call,
      });
      expect(rows.find(({ check }) => check === 'claude login')).toMatchObject({ ok: false, detail: message });
      expect(f.calls.some(([name]) => name === 'create')).toBe(false);
      expect(JSON.stringify([rows, f.calls])).not.toContain(token);
    }
  }
});

test('Claude credentials in private command env pass by name only', async () => {
  const f = fixture();
  const env = { ANTHROPIC_API_KEY: 'private-test-credential' };
  const runtime = new SbxRuntime(f.config, f.opts, f.call);
  await expect(runtime.prepare(agentRun(agentSpec(), f.repo), { env })).rejects.toThrow('Claude credentials');
  await expect(
    runtime.command(f.repo, { 'ANTHROPIC_API_KEY=literal': 'value' }, new AbortController().signal),
  ).rejects.toThrow('invalid sandbox environment variable name');
  expect(f.calls).toEqual([]);
  const launch = await runtime.command(f.repo, env, new AbortController().signal);
  expect(launch.env).toEqual(env);
  expect(launch.argv(['tool'])).toContain('ANTHROPIC_API_KEY');
  expect(JSON.stringify([launch.argv(['tool']), f.calls])).not.toContain(env.ANTHROPIC_API_KEY);
  await runtime.stop();
});

test('doctor reads scenario credentials from the first Run response and checks only its temporary sbx', async () => {
  const f = fixture();
  const config = resolveConfig(
    MusherConfig.parse({
      providers: { anthropic: {} },
      runtime: { sbx: f.config },
      scenario: { command: ['fixture-scenario'] },
    }),
    f.dir,
  );
  const token = 'private-doctor-fixture-value';
  const peer = doctorScenario({ env: {}, secret: { ANTHROPIC_API_KEY: token } });
  let tempWorkspace: string | undefined;
  f.names.add('existing-sandbox');
  const rows = await doctor(settingsOf(config, {}, f.run.stateDir), {
    connectScenario: () => peer,
    sbxCall: async (args, env) => {
      if (args[0] !== 'exec' || isWake(args)) return f.call(args);
      await f.call(args);
      tempWorkspace = args[args.indexOf('-w') + 1];
      expect(args).toContain('ANTHROPIC_API_KEY');
      expect(args.slice(-3, -1)).toEqual(['sh', '-c']);
      expect(env?.ANTHROPIC_API_KEY).toBe(token);
      return { code: 0, out: `${token}\nANTHROPIC_API_KEY\n` };
    },
  });
  expect(rows.find(({ check }) => check === 'claude login')).toEqual({
    check: 'claude login',
    ok: true,
    detail: 'ANTHROPIC_API_KEY inside sbx',
  });
  expect(rows.find(({ check }) => check === 'plugins')?.ok).toBe(true);
  expect(peer.descriptions).toBe(1);
  expect(peer.received).toEqual(['open']);
  expect(peer.closed).toBe(true);
  expect([...f.names]).toEqual(['existing-sandbox']);
  expect(f.calls.filter(([command]) => command === 'rm')).toHaveLength(1);
  expect(JSON.stringify(f.calls)).not.toContain(token);
  expect(JSON.stringify(rows)).not.toContain(token);
  expect(existsSync(f.run.stateDir)).toBe(false);
  expect(tempWorkspace).toBeDefined();
  expect(existsSync(tempWorkspace!)).toBe(false);
});

test('doctor keeps host-provided credentials and removes its sandbox after a failed probe', async () => {
  const f = fixture();
  const name = 'CLAUDE_CODE_OAUTH_TOKEN';
  const token = 'private-host-fixture-value';
  const config = resolveConfig(
    MusherConfig.parse({
      providers: { anthropic: {} },
      runtime: { sbx: { ...f.config, secrets: [name] } },
    }),
    f.dir,
  );
  const before = process.env[name];
  process.env[name] = token;
  try {
    const rows = await doctor(settingsOf(config, {}, f.run.stateDir), {
      sbxCall: async (args, env) => {
        if (args[0] !== 'exec' || isWake(args)) return f.call(args);
        await f.call(args);
        expect(args).toContain(name);
        expect(env?.[name]).toBe(token);
        return { code: 77, out: token };
      },
    });
    expect(rows.find(({ check }) => check === 'claude login')).toMatchObject({
      ok: false,
      detail: 'could not check Claude credentials inside sbx (exit code 77)',
    });
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(JSON.stringify(f.calls)).not.toContain(token);
    expect(f.names.size).toBe(0);
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
});

test('runtime overlay reaches agents and commands, secrets stay out of argv and VM metadata', async () => {
  const f = fixture();
  const response = { env: { SERVICE_ENDPOINT: 'host:123' }, secret: { SERVICE_AUTH: 'private-runtime-value' } };
  const runtime = new SbxRuntime(f.config, { ...f.opts, runtimeEnvironment: async () => response }, f.call);
  await runtime.start();
  const agent = await runtime.prepare(agentRun(agentSpec(), f.repo));
  const command = await runtime.command(f.repo, { CUSTOM: 'value' }, new AbortController().signal);
  for (const launch of [agent.launch, command]) {
    expect(launch.argv(['tool'])).toContain('SERVICE_ENDPOINT=host:123');
    expect(launch.argv(['tool'])).toContain('SERVICE_AUTH');
    expect(launch.argv(['tool']).join(' ')).not.toContain('private-runtime-value');
    expect(launch.env.SERVICE_AUTH).toBe('private-runtime-value');
  }
  const created = f.calls.find((args) => args[0] === 'create')!;
  expect(created.join(' ')).not.toContain('SERVICE_');
  const manifest = readFileSync(sandboxLocation(f.run).manifest, 'utf8');
  expect(manifest).not.toContain('SERVICE_');
  expect(manifest).not.toContain('private-runtime-value');
  await runtime.stop();
  const fresh = new SbxRuntime(
    f.config,
    {
      ...f.opts,
      runtimeEnvironment: async () => ({
        env: { SERVICE_ENDPOINT: 'host:456' },
        secret: { SERVICE_AUTH: 'new-private-value' },
      }),
    },
    f.call,
  );
  await fresh.start();
  const resumed = await fresh.prepare(agentRun(agentSpec(), f.repo));
  expect(resumed.launch.name).toBe(agent.launch.name);
  expect(resumed.launch.env.SERVICE_AUTH).toBe('new-private-value');
  expect(resumed.launch.argv(['tool'])).toContain('SERVICE_ENDPOINT=host:456');
  expect(f.calls.filter((args) => args[0] === 'create')).toHaveLength(1);
  await fresh.stop();
});

test('runtime overlays reject malformed names, overlapping maps and environment conflicts before create', async () => {
  const invalid: readonly RuntimeEnvironment[] = [
    { env: { 'BAD=NAME': 'private-value' }, secret: {} },
    { env: { SERVICE_ENDPOINT: 'bad\0value' }, secret: {} },
    { env: {}, secret: { 'BAD=NAME': 'private-value' } },
    { env: {}, secret: { SERVICE_AUTH: 'bad\0value' } },
    { env: { SERVICE_AUTH: 'plain' }, secret: { SERVICE_AUTH: 'private' } },
  ];
  for (const response of invalid) {
    const f = fixture();
    const runtime = new SbxRuntime(f.config, { ...f.opts, runtimeEnvironment: async () => response }, f.call);
    await expect(runtime.command(f.repo, {}, new AbortController().signal)).rejects.toThrow(
      'invalid scenario runtime environment',
    );
    expect(f.calls).toEqual([]);
    await runtime.stop();
  }
  for (const source of ['config', 'secret', 'command', 'provider', 'runtime']) {
    const f = fixture();
    const config = SbxConfig.parse({
      ...f.config,
      ...(source === 'config' ? { env: { SERVICE_AUTH: 'configured' } } : {}),
      ...(source === 'secret' ? { secrets: ['SERVICE_AUTH'] } : {}),
    });
    const runtime = new SbxRuntime(
      config,
      {
        ...f.opts,
        ...(source === 'runtime' ? { env: { SERVICE_AUTH: 'runtime' } } : {}),
        runtimeEnvironment: async () => ({ env: {}, secret: { SERVICE_AUTH: 'private-value' } }),
      },
      f.call,
    );
    if (source === 'provider') {
      await expect(
        runtime.prepare(agentRun(agentSpec(), f.repo), { env: { SERVICE_AUTH: 'provider' } }),
      ).rejects.toThrow('conflicts');
    } else {
      await expect(
        runtime.command(f.repo, source === 'command' ? { SERVICE_AUTH: 'command' } : {}, new AbortController().signal),
      ).rejects.toThrow('conflicts');
    }
    expect(f.calls).toEqual([]);
    await runtime.stop();
  }
});

test('aborting while preparation waits prevents sandbox creation', async () => {
  const f = fixture();
  const controller = new AbortController();
  const ready = deferred<{ env: Record<string, string>; secret: Record<string, string> }>();
  const runtime = new SbxRuntime(f.config, { ...f.opts, runtimeEnvironment: () => ready.promise }, f.call);
  const launch = runtime.command(f.repo, {}, controller.signal);
  controller.abort();
  ready.resolve({ env: {}, secret: {} });
  await expect(launch).rejects.toThrow();
  expect(f.calls).toEqual([]);
  await runtime.stop();
});

test('supervisor can be first: it shares the preparation gate and launch overlay with agent and command', async () => {
  const f = fixture();
  const ready = deferred<{ env: Record<string, string>; secret: Record<string, string> }>();
  const entered = deferred<void>();
  const launches: AgentRun[] = [];
  const dry = new DryRunProvider({});
  const config = resolveConfig(
    MusherConfig.parse({
      runtime: { sbx: { ...f.config, claude_home: join(f.dir, 'claude') } },
      providers: { openai: { home: join(f.dir, 'codex') } },
    }),
    f.dir,
  );
  const runners = new Runners(settingsOf(config, {}, f.run.stateDir), {
    dryRun: dry,
    router: {
      sbxCall: f.call,
      providers: () => ({
        start: (run) => {
          launches.push(run);
          return dry.start(run);
        },
      }),
    },
  });
  const runner = runners.forRun(
    () => undefined,
    f.run.id,
    f.repo,
    [],
    () => {
      entered.resolve();
      return ready.promise;
    },
  );
  const supervisor = runners.forSupervisor(() => undefined);
  const invocation = (label: string) => ({
    spec: agentSpec(),
    node: label,
    label,
    cwd: f.repo,
    output: null,
    prompt: 'work',
    resume: null,
    continuePrompt: null,
    signal: new AbortController().signal,
  });
  await runner.open?.();
  try {
    const supervising = supervisor.run(invocation('supervisor'), () => undefined);
    await entered.promise;
    const agent = runner.run(invocation('agent'), () => undefined);
    const command = runner.sandboxLaunch!(f.repo, {}, new AbortController().signal);
    expect(launches).toEqual([]);
    expect(f.calls.some((args) => args[0] === 'create')).toBe(false);
    ready.resolve({ env: {}, secret: { SERVICE_AUTH: 'shared-runtime-secret' } });
    const [, , commandLaunch] = await Promise.all([supervising, agent, command]);
    expect(launches.map((run) => run.label).sort()).toEqual(['agent', 'supervisor']);
    for (const launch of [...launches.map((run) => run.launch!), commandLaunch]) {
      expect(launch.env.SERVICE_AUTH).toBe('shared-runtime-secret');
      expect(launch.argv(['tool'])).toContain('SERVICE_AUTH');
      expect(launch.argv(['tool']).join(' ')).not.toContain('shared-runtime-secret');
    }
  } finally {
    await runner.close?.();
  }
  await expect(supervisor.run(invocation('late'), () => undefined)).rejects.toThrow('прогон сейчас не идёт');
});

test('a corrupt run manifest fails the first launch with its path', async () => {
  const f = fixture();
  const manifest = sandboxLocation(f.run).manifest;
  mkdirSync(join(f.run.stateDir, 'sandboxes'), { recursive: true });
  writeFileSync(manifest, '{not json');
  const runtime = new SbxRuntime(f.config, f.opts, f.call);
  await expect(runtime.command(f.repo, {}, new AbortController().signal)).rejects.toThrow(
    `run sandbox manifest ${manifest} is unreadable`,
  );
  await runtime.stop();
});

test('a supervisor still waiting on preparation cannot launch after run teardown', async () => {
  const f = fixture();
  const ready = deferred<{ env: Record<string, string>; secret: Record<string, string> }>();
  const entered = deferred<void>();
  let launches = 0;
  const dry = new DryRunProvider({});
  const settings = settingsOf(resolveConfig(MusherConfig.parse({}), f.dir), {}, f.run.stateDir);
  const runners = new Runners(settings, {
    dryRun: dry,
    providers: () => ({
      start: (run) => {
        launches++;
        return dry.start(run);
      },
    }),
  });
  const runner = runners.forRun(
    () => undefined,
    f.run.id,
    f.repo,
    [],
    () => {
      entered.resolve();
      return ready.promise;
    },
  );
  await runner.open?.();
  const pending = runners
    .forSupervisor(() => undefined)
    .run(
      {
        spec: agentSpec(),
        node: 'supervisor',
        label: 'supervisor',
        cwd: f.repo,
        output: null,
        prompt: 'work',
        resume: null,
        continuePrompt: null,
        signal: new AbortController().signal,
      },
      () => undefined,
    );
  await entered.promise;
  await runner.close?.();
  ready.resolve({ env: {}, secret: {} });
  await expect(pending).rejects.toThrow('detached');
  expect(launches).toBe(0);
});

function catalog(dir: string): string {
  const root = join(dir, 'catalog');
  for (const id of ['ast-index', 'review']) {
    mkdirSync(join(root, id, 'scripts'), { recursive: true });
    writeFileSync(
      join(root, id, 'SKILL.md'),
      `---\nname: ${id}\ndescription: Locate symbols.\n---\nRead scripts/find.\n`,
    );
    writeFileSync(join(root, id, 'scripts/find'), 'original', { mode: 0o755 });
  }
  return root;
}

test('a command pins the catalog, concurrent providers share the same read-only selection, resume reuses its bytes', async () => {
  const f = fixture();
  const skillsRoot = catalog(f.dir);
  const opts = { ...f.opts, skillsRoot };
  const runtime = new SbxRuntime(f.config, opts, f.call);
  await runtime.command(f.repo, {}, new AbortController().signal);
  writeFileSync(join(skillsRoot, 'ast-index/scripts/find'), 'changed after VM creation');
  const selected = (provider: 'anthropic' | 'openai', skills: string[]) =>
    agentRun(agentSpec('read', { provider, skills }), f.repo);
  const [claude, codex, review] = await Promise.all([
    runtime.prepare(selected('anthropic', ['ast-index'])),
    runtime.prepare(selected('openai', ['ast-index'])),
    runtime.prepare(selected('openai', ['review', 'ast-index'])),
  ]);
  const plugin = claude.skillPlugin!;
  expect(codex.skillPlugin).toBe(plugin);
  expect(review.skillPlugin).not.toBe(plugin);
  const script = join(plugin, 'skills/ast-index/scripts/find');
  expect(readFileSync(script, 'utf8')).toBe('original');
  expect(statSync(script).mode & 0o111).toBeTruthy();
  expect(existsSync(join(plugin, 'skills/review'))).toBe(false);
  expect(existsSync(join(review.skillPlugin!, 'skills/review/SKILL.md'))).toBe(true);
  const create = f.calls.find((args) => args[0] === 'create');
  expect(create).toContain(dirname(plugin) + ':ro');
  expect(create?.some((arg) => arg.startsWith(skillsRoot))).toBe(false);
  expect(claude.instructions).not.toContain('Read scripts/find.');
  expect((await runtime.prepare(selected('anthropic', []))).skillPlugin).toBeUndefined();
  await expect(runtime.prepare(selected('openai', ['unknown']))).rejects.toThrow('unknown skill ID');
  await runtime.stop();
  rmSync(skillsRoot, { recursive: true });
  const resumed = new SbxRuntime(f.config, opts, f.call);
  expect((await resumed.prepare(selected('openai', ['ast-index']))).skillPlugin).toBe(plugin);
  await removeRunSandbox(f.config, f.run, f.call);
  expect(existsSync(plugin)).toBe(false);
});

test('rejects skill links, non-skills plugin hooks, writable snapshot overlap and missing definitions', async () => {
  for (const change of ['asset-link', 'skill-link', 'hooks', 'overlap', 'missing']) {
    const f = fixture();
    const skillsRoot = catalog(f.dir);
    if (change === 'asset-link') symlinkSync(f.repo, join(skillsRoot, 'ast-index/scripts/out'));
    if (change === 'skill-link') symlinkSync(f.repo, join(skillsRoot, 'alias'));
    if (change === 'hooks')
      writeFileSync(
        join(skillsRoot, 'ast-index/SKILL.md'),
        '---\nname: ast-index\ndescription: Check\nhooks: {}\n---\nRead.\n',
      );
    if (change === 'missing') rmSync(join(skillsRoot, 'ast-index/SKILL.md'));
    const runtime = new SbxRuntime(
      f.config,
      {
        ...f.opts,
        skillsRoot,
        shared: [...f.opts.shared, ...(change === 'overlap' ? [f.dir] : [])],
      },
      f.call,
    );
    await expect(runtime.prepare(agentRun(agentSpec('read', { skills: ['ast-index'] }), f.repo))).rejects.toThrow();
    expect(f.calls.some((args) => args[0] === 'create')).toBe(false);
  }
});
