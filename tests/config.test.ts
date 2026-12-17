import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { stringify } from 'yaml';
import { CLI_KEYS, cliConfig } from '../src/cli/config.ts';
import { ConfigError, durationMs, loadConfig, parseSet, settingsOf, supervisorSpec } from '../src/config/index.ts';
import { scenarioEnvironment } from '../src/engine/scenario.ts';
import { parseAgent, specOf } from '../src/flow/agent.ts';
import { agentOf } from '../src/scenario/agent.ts';
import { Effort, Provider, type Agent } from '../src/scenario/protocol.ts';
import { tempDir } from './toy.ts';

const BASE = { params: {} };

function write(dir: string, data: unknown, file = 'musher.yaml'): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), stringify(data));
  return join(dir, file);
}

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

test('paths are resolved against the config, ~ and $VARS expanded', () => {
  const dir = tempDir('musher-cfg-');
  process.env.PROMPTS = join(dir, 'p');
  process.env.SOCK = '/run/agent.sock';
  const runtime = {
    sbx: {
      template: 'img',
      mounts: [{ path: '~/cache' }, { path: 'tmp', mode: 'rw' }],
      secrets: ['GH_TOKEN'],
      env: { SOCK: '$SOCK' },
    },
  };
  mkdirSync(join(dir, 'cfg', 'agents'), { recursive: true });
  writeFileSync(join(dir, 'cfg', 'agents', 'supervisor.md'), 'You supervise.');
  const supervisor = { path: 'agents/supervisor.md', provider: 'anthropic' as const, model: 'sonnet' };
  const scenario = { command: ['bun', 'scenario.ts'], cwd: 'src', env: { SOCK: '$SOCK' } };
  const providers = { openai: { home: '~/codex' } };
  const path = write(join(dir, 'cfg'), { runtime, supervisor, scenario, providers });

  const config = loadConfig(path);

  const sbx = config.runtime.sbx;
  expect(sbx.mounts).toEqual([
    { path: join(homedir(), 'cache'), mode: 'ro' },
    { path: join(dir, 'cfg', 'tmp'), mode: 'rw' },
  ]);
  expect(sbx.env).toEqual({ SOCK: '/run/agent.sock' });
  expect(sbx.secrets).toEqual(['GH_TOKEN']);
  expect(sbx.claude_home).toBe(join(homedir(), '.musher', 'claude'));
  expect(config.supervisor).toEqual({ ...supervisor, path: join(dir, 'cfg', 'agents', 'supervisor.md') });
  expect(config.scenario).toEqual({
    command: ['bun', 'scenario.ts'],
    cwd: join(dir, 'cfg', 'src'),
    env: { SOCK: '/run/agent.sock' },
    timeout: 120,
  });
  expect(config.providers.openai.home).toBe(join(homedir(), 'codex'));
  expect(config.providers.anthropic).toEqual({ plugins: [] }); // no section: its defaults
  expect(config.configured).toEqual(['openai']);
  expect(config.baseDir).toBe(join(dir, 'cfg'));
});

test('an unset variable, an unknown key, graphs, agents and a bad provider are refused, naming the file', () => {
  const dir = tempDir('musher-cfg-');
  delete process.env.MUSHER_UNSET;
  const unset = write(join(dir, 'a'), { runtime: { sbx: { mounts: [{ path: '$MUSHER_UNSET/cache' }] } } });
  expect(() => loadConfig(unset)).toThrow(/unset variable/);
  const unknown = write(join(dir, 'b'), { ...BASE, nope: 1 });
  expect(() => loadConfig(unknown)).toThrow(new RegExp(unknown.replaceAll('/', '\\/')));
  for (const key of ['graphs', 'default_graph', 'agents', 'instructions', 'repo_docs']) {
    const obsolete = write(join(dir, 'obsolete'), { [key]: {} });
    expect(() => loadConfig(obsolete)).toThrow(key);
  }
  const provider = write(join(dir, 'e'), { supervisor: { path: 's.md', provider: 'mistral', model: 'm' } });
  expect(() => loadConfig(provider)).toThrow(ConfigError);
  expect(() => loadConfig(join(dir, 'missing.yaml'))).toThrow(/нет конфига/);
});

test("editor and status are the CLI's keys: the engine leaves them out, the CLI reads and checks them", () => {
  const dir = tempDir('musher-cfg-');
  const path = write(join(dir, 'a'), {
    params: { x: 1 },
    editor: 'zed --new-window',
    status: { terminal: { bell: false } },
  });
  expect(() => loadConfig(path)).toThrow(/editor/); // not the engine's
  expect(loadConfig(path, CLI_KEYS).params).toEqual({ x: 1 });
  expect(cliConfig(path, {})).toEqual({
    editor: 'zed --new-window',
    status: { terminal: { title: true, progress: true, notify: 'auto', bell: false } },
    splash: true,
  });
  expect(cliConfig(path, { MUSHER_STATUS: 'off' }).status.terminal).toBe(false);
  expect(cliConfig(write(join(dir, 'b'), BASE), {})).toEqual({
    editor: null,
    status: { terminal: { title: true, progress: true, notify: 'auto', bell: true } },
    splash: true,
  });
  const file = write(join(dir, 'c'), { ...BASE, status: { file: true } }); // no status file any more
  expect(() => cliConfig(file, {})).toThrow(ConfigError);
  expect(() => cliConfig(file, {})).toThrow(/file/);
  expect(() => loadConfig(write(join(dir, 'd'), { ...BASE, nope: 1 }), CLI_KEYS)).toThrow(/nope/); // other keys stay refused
});

test("splash is the CLI's key too: on unless false; MUSHER_SPLASH=off turns it off whatever the yaml says", () => {
  const dir = tempDir('musher-cfg-');
  expect(CLI_KEYS).toContain('splash');
  const off = write(join(dir, 'a'), { ...BASE, splash: false });
  expect(() => loadConfig(off)).toThrow(/splash/); // not the engine's
  expect(loadConfig(off, CLI_KEYS).params).toEqual({});
  expect(cliConfig(off, {}).splash).toBe(false);
  const on = write(join(dir, 'b'), BASE);
  expect(cliConfig(on, {}).splash).toBe(true);
  expect(cliConfig(on, { MUSHER_SPLASH: 'off' }).splash).toBe(false);
  expect(cliConfig(on, { MUSHER_SPLASH: 'on' }).splash).toBe(true); // only `off` turns it off
  expect(cliConfig(on, { MUSHER_STATUS: 'off' }).splash).toBe(true); // the status's switch is the status's
  expect(() => cliConfig(write(join(dir, 'c'), { ...BASE, splash: 'yes' }), {})).toThrow(ConfigError);
});

test("the supervisor: its .md must be there, its prompt (if any) must compile; none: musher's built-in prompt", () => {
  const dir = tempDir('musher-cfg-');
  const supervisor = { path: 's.md', provider: 'anthropic' as const, model: 'sonnet' };
  expect(() => loadConfig(write(join(dir, 'a'), { supervisor }))).toThrow(/supervisor.path: .*s\.md not found/);
  writeFileSync(join(dir, 'b.md'), 'x');
  const prompted = { ...supervisor, path: '../b.md', prompt: 'p.md' };
  expect(() => loadConfig(write(join(dir, 'b'), { supervisor: prompted }))).toThrow(/supervisor: no prompt file p.md/);
  const ok = write(join(dir, 'c'), { supervisor: { ...supervisor, path: '../b.md', effort: 'low', timeout: 60 } });
  expect(loadConfig(ok).supervisor).toEqual({ ...supervisor, path: join(dir, 'b.md'), effort: 'low', timeout: 60 });
  expect(() => loadConfig(write(join(dir, 'd'), { supervisor: { ...supervisor, timeout: 5 } }))).toThrow(ConfigError);
});

test("prune's default age: <n>d or <n>h, a bad one refused at load", () => {
  const dir = tempDir('musher-cfg-');
  expect(loadConfig(write(join(dir, 'a'), BASE)).prune).toEqual({ older_than: '7d' });
  expect(loadConfig(write(join(dir, 'b'), { prune: { older_than: '12h' } })).prune.older_than).toBe('12h');
  expect(() => loadConfig(write(join(dir, 'c'), { prune: { older_than: 'soon' } }))).toThrow(/expected <n>d or <n>h/);
  expect([durationMs('2d', 'x'), durationMs('3h', 'x')]).toEqual([2 * 86_400_000, 3 * 3_600_000]);
  expect(() => durationMs('1w', '--older-than')).toThrow(
    new ConfigError('--older-than: "1w" is not a duration: expected <n>d or <n>h (7d, 12h)'),
  );
});

test('a linked config reads paths next to the real file', () => {
  const dir = tempDir('musher-cfg-');
  const real = write(join(dir, 'scenario'), BASE);
  mkdirSync(join(dir, 'home'));
  symlinkSync(real, join(dir, 'home', 'musher.yaml'));

  expect(loadConfig(join(dir, 'home', 'musher.yaml')).baseDir).toBe(join(dir, 'scenario'));
});

test('--set values are yaml and override the params', () => {
  expect(parseSet(['env=dev1', 'n=3', 'flag=true', 'list=[a, b]'])).toEqual({
    env: 'dev1',
    n: 3,
    flag: true,
    list: ['a', 'b'],
  });
  expect(() => parseSet(['nothing'])).toThrow(ConfigError);
  const dir = tempDir('musher-cfg-');
  const config = loadConfig(write(dir, { params: { env: 'dev0', language: 'Russian' } }));
  expect(settingsOf(config, { set: ['env=dev9'] }, dir).params).toEqual({ env: 'dev9', language: 'Russian' });
});

test('an agent as its call sends it: provider, model, effort and access from the call, its role and tools from its .md', () => {
  const agent = (more: Partial<Agent>) =>
    ({
      name: 'rev',
      provider: Provider.OPENAI,
      model: 'gpt-6-luna',
      effort: Effort.UNSPECIFIED,
      readOnly: false,
      ...more,
    }) as Agent;
  const definition = '---\nname: other\nmodel: haiku\ndescription: reviews\ntools: Read, Bash\n---\n\nBe brief.\n';
  const rev = agentOf(agent({ definition, effort: Effort.LOW, timeout: 60, readOnly: true }));
  expect(rev).toEqual({
    name: 'rev', // the call's, not the frontmatter's
    description: 'reviews',
    prompt: 'Be brief.',
    provider: 'openai',
    model: 'gpt-6-luna', // the .md's own model is not used
    tools: ['Read', 'Bash'],
    effort: 'low',
    timeout: 60,
    sandbox: 'read',
  });
  expect(agentOf(agent({ definition: 'x', provider: Provider.ANTHROPIC }))).toMatchObject({
    provider: 'anthropic',
    tools: [],
    prompt: 'x',
    effort: null,
    timeout: null,
    sandbox: 'write',
  });
  expect(() => agentOf(agent({ definition: 'x', provider: Provider.UNSPECIFIED }))).toThrow('agent "rev": no provider');

  const dir = tempDir('musher-reg-');
  writeFileSync(join(dir, 's.md'), '---\ntools: Read\n---\nYou supervise.');
  const supervisor = supervisorSpec({
    path: join(dir, 's.md'),
    provider: 'anthropic',
    model: 'sonnet',
    effort: 'high',
  });
  expect(supervisor).toMatchObject({
    name: 'supervisor',
    prompt: 'You supervise.',
    tools: ['Read'],
    effort: 'high',
    sandbox: 'read',
  });
  expect(parseAgent('---\nname: x\ntools: Read, Bash\n---\n\nBody: with colon\n')).toEqual({
    meta: { name: 'x', tools: 'Read, Bash' },
    body: 'Body: with colon',
  });
});

test('sbx accepts a single nonempty template and rejects provider-specific templates', () => {
  const dir = tempDir('musher-sbx-config-');
  const current = write(join(dir, 'current'), {
    runtime: { sbx: { template: 'common-tools', env: { HOME: '/home/agent' } } },
    providers: { openai: { home: '~/.musher/codex' } },
  });
  const config = loadConfig(current);
  expect(config.runtime.sbx.template).toBe('common-tools');
  expect(config.providers.openai.home).toBe(join(homedir(), '.musher', 'codex'));
  expect(config.runtime.sbx.env.HOME).toBe('/home/agent');
  expect(loadConfig(write(join(dir, 'dry-run'), {})).runtime.sbx.template).toBeNull();
  for (const template of ['', '   ']) {
    const empty = write(join(dir, 'empty'), { runtime: { sbx: { template } } });
    expect(() => loadConfig(empty)).toThrow(/template/);
  }
  const legacy = write(join(dir, 'legacy'), {
    runtime: { sbx: { templates: { anthropic: 'common-tools', openai: 'common-tools' } } },
  });
  expect(() => loadConfig(legacy)).toThrow(/templates/);
});

test('sbx requires variable names for env and secrets', () => {
  const dir = tempDir('musher-sbx-config-');
  for (const sbx of [{ env: { 'BAD=NAME': 'value' } }, { secrets: ['BAD=NAME'] }]) {
    const invalid = write(dir, { runtime: { sbx } });
    expect(() => loadConfig(invalid)).toThrow(ConfigError);
  }
});

test('shared skills config follows the physical config path; agents explicitly declare portable IDs', () => {
  const dir = tempDir();
  const config = write(join(dir, 'release'), { skills: { root: './skills' } });
  const linked = join(dir, 'musher.yaml');
  symlinkSync(config, linked);
  expect(loadConfig(linked).skills?.root).toBe(join(dir, 'release', 'skills'));
  const make = (header: string) =>
    specOf('coder', `---\n${header}\n---\nCode.`, {
      provider: 'openai',
      model: 'm',
      effort: null,
      timeout: null,
      sandbox: 'read',
    });
  expect(make('tools: Read').skills).toBeUndefined();
  expect(make('skills: ast-index, go-check').skills).toEqual(['ast-index', 'go-check']);
  for (const invalid of ['../outside', 'a,,b', 'a--b', 'a, a', '[a, b]', 'A'])
    expect(() => make('skills: ' + invalid)).toThrow('skill IDs');
});

test('scenario receives only the sorted reserved names from effective sbx settings even with a scenario env override', () => {
  const dir = tempDir();
  const cfg = loadConfig(write(dir, { runtime: { sbx: { env: { ALPHA: 'dummy-value' }, secrets: ['ZETA'] } } }));
  const env = scenarioEnvironment(settingsOf(cfg), { MUSHER_SCENARIO_RESERVED_ENV: 'spoofed' });
  const names = JSON.parse(env.MUSHER_SCENARIO_RESERVED_ENV!) as string[];
  expect(names).toEqual([...new Set(names)].sort());
  for (const name of ['ALPHA', 'ZETA', 'CODEX_HOME', 'CODEX_SQLITE_HOME', 'CLAUDE_CONFIG_DIR', 'GIT_OPTIONAL_LOCKS'])
    expect(names).toContain(name);
  expect(names).not.toContain('dummy-value');
  expect(names).not.toContain('PATH');
});
