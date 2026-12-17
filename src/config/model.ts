/**
 * `musher.yaml`: what is changed without programming — the agents' sandbox (`runtime.sbx`), `providers`,
 * `params`, the `supervisor` and `prune` (the default age of `musher prune`). The scenario process supplies
 * flows and agents. A frontend reads its own keys from the same file (the CLI reads `editor` and `status`).
 * `loadConfig` leaves those keys out.
 *
 * Relative paths are taken from the directory of the real file (the config may be a symlink); `~` and `$VARS` expand.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { errorMessage } from '../core/errors.ts';
import { Templates } from '../core/template.ts';
import { Effort, ProviderName } from '../flow/agent.ts';
import { CLAUDE_TOKENS } from './env.ts';

export { Effort, ProviderName } from '../flow/agent.ts';

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/**
 * Who the developer's messages go to while a run works: musher's own agent, not the scenario's — its .md, provider and
 * model here, and its prompt: a nunjucks file rendered with musher's own variables (the message, the run's journal…),
 * or musher's built-in one.
 */
export const SupervisorConfig = z.strictObject({
  path: z.string(), // its .md: frontmatter (description, tools) and the system prompt
  provider: ProviderName,
  model: z.string(), // passed to the provider as is
  effort: Effort.optional(),
  timeout: z.number().int().min(30).optional(), // seconds per call; none: no limit
  prompt: z.string().optional(), // a nunjucks file relative to the config; none: musher's built-in
});
export type SupervisorConfig = z.output<typeof SupervisorConfig>;

/** A span of time as musher.yaml and the CLI write it: `<n>d` (days) or `<n>h` (hours). */
const Duration = z.string().regex(/^\d+[dh]$/, 'expected <n>d or <n>h (7d, 12h)');

const HOUR_MS = 3_600_000;

/** A `Duration` in milliseconds; anything else is a `ConfigError` naming `where`. */
export function durationMs(text: string, where: string): number {
  if (!Duration.safeParse(text).success)
    throw new ConfigError(`${where}: ${JSON.stringify(text)} is not a duration: expected <n>d or <n>h (7d, 12h)`);
  const n = Number(text.slice(0, -1));
  return text.endsWith('d') ? n * 24 * HOUR_MS : n * HOUR_MS;
}

/** `musher prune`'s defaults: it never runs by itself. */
const PruneConfig = z.strictObject({
  older_than: Duration.default('7d'), // finished runs not updated for this long are removed
});

const Mode = z.enum(['rw', 'ro']);
const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'a variable name');

export const SbxConfig = z.strictObject({
  binary: z.string().min(1).default('sbx'),
  pull: z.enum(['always', 'missing', 'never']).optional(),
  template: z.string().trim().min(1).nullable().default(null),
  mounts: z.array(z.strictObject({ path: z.string(), mode: Mode.default('ro') })).default([]),
  env: z.record(EnvName, z.string()).default({}),
  secrets: z.array(EnvName).default([...CLAUDE_TOKENS]),
  claude_home: z.string().default('~/.musher/claude'),
});
export type SbxConfig = z.output<typeof SbxConfig>;

const RuntimeConfig = z.strictObject({
  sbx: SbxConfig.default(SbxConfig.parse({})),
});
type RuntimeConfig = z.output<typeof RuntimeConfig>;

const AnthropicConfig = z.strictObject({ plugins: z.array(z.string()).default([]) });
const OpenAIConfig = z.strictObject({
  command: z.string().nullable().default(null), // the codex executable in the container
  home: z.string().default('~/.musher/codex'), // host path, mounted at the same absolute CODEX_HOME in sbx
  config: z.record(z.string(), z.unknown()).default({}),
});

/** A section per provider the scenario's agents use (`doctor` checks their logins); none: its defaults. */
const ProvidersConfig = z.strictObject({
  anthropic: AnthropicConfig.optional(),
  openai: OpenAIConfig.optional(),
});

/** Every provider's settings, the ones musher.yaml leaves out at their defaults. */
export interface ProvidersSettings {
  anthropic: z.output<typeof AnthropicConfig>;
  openai: z.output<typeof OpenAIConfig>;
}

/** Seconds a scenario's step (and its process's start) may take when musher.yaml names no `timeout`. */
export const DEFAULT_SCENARIO_TIMEOUT_S = 120;

/**
 * The scenario's process (`src/scenario/`): spawned when a run starts or resumes, it describes the flows and does
 * every node's step as a gRPC server on the unix socket MUSHER_SCENARIO_SOCKET names. `command` is the argv (no
 * shell; a relative program is found from `cwd`), `env` goes on top of musher's environment, `timeout` is the
 * seconds a step (and the process's start) may take — the other calls get 30.
 */
const ScenarioConfig = z.strictObject({
  command: z.array(z.string()).min(1),
  cwd: z.string().nullable().default(null), // default: musher.yaml's directory
  env: z.record(z.string(), z.string()).default({}),
  timeout: z.number().int().min(1).default(DEFAULT_SCENARIO_TIMEOUT_S),
});
type ScenarioConfig = z.output<typeof ScenarioConfig>;

/** The config's file name: what a config dir holds, what ~/.musher links to. */
export const CONFIG_FILE = 'musher.yaml';

export const MusherConfig = z.strictObject({
  skills: z.strictObject({ root: z.string().trim().min(1) }).optional(),
  scenario: ScenarioConfig.nullable().default(null), // none: no flows to run (status, discard, doctor still work)
  params: z.record(z.string(), z.unknown()).default({}), // the scenario gets them; the supervisor's prompt: `params`
  runtime: RuntimeConfig.default(RuntimeConfig.parse({})),
  providers: ProvidersConfig.default({}),
  supervisor: SupervisorConfig.nullable().default(null),
  prune: PruneConfig.default(PruneConfig.parse({})),
});
export type MusherConfig = z.output<typeof MusherConfig>;

/** A loaded config: its values with paths made absolute, and the directory the supervisor's files are relative to. */
export interface LoadedConfig extends Omit<MusherConfig, 'providers'> {
  providers: ProvidersSettings;
  configured: readonly ProviderName[]; // the providers musher.yaml has a section for
  path: string; // the real file
  baseDir: string;
}

/** The file read and checked; `frontend` — its top-level keys a frontend reads (and checks) itself, left out here. */
export function loadConfig(path: string, frontend: readonly string[] = []): LoadedConfig {
  if (!existsSync(path))
    throw new ConfigError(
      `нет конфига: ${path} (укажи --config, MUSHER_CONFIG или сделай ~/.musher/musher.yaml ссылкой на конфиг сценария)`,
    );
  const real = realpathSync(path);
  try {
    const data: unknown = parse(readFileSync(real, 'utf8')) ?? {};
    return resolveConfig(MusherConfig.parse(without(data, frontend)), dirname(real), real);
  } catch (error) {
    throw new ConfigError(`${path}: ${errorMessage(error)}`);
  }
}

/** The yaml's mapping without `keys` (anything else as it is: the schema refuses it). */
function without(data: unknown, keys: readonly string[]): unknown {
  if (typeof data !== 'object' || data === null || Array.isArray(data) || !keys.length) return data;
  return Object.fromEntries(Object.entries(data).filter(([key]) => !keys.includes(key)));
}

/** Paths made absolute (`~`, `$VARS`, relative to `baseDir`), the providers' defaults filled, the supervisor checked. */
export function resolveConfig(
  config: MusherConfig,
  baseDir: string,
  path = resolve(baseDir, CONFIG_FILE),
): LoadedConfig {
  const absolute = (value: string, where: string) => {
    const expanded = expand(value);
    if (expanded.includes('$')) throw new ConfigError(`${where}: ${JSON.stringify(value)} uses an unset variable`);
    return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
  };
  const runtime: RuntimeConfig = {
    sbx: {
      ...config.runtime.sbx,
      mounts: config.runtime.sbx.mounts.map((mount) => ({
        ...mount,
        path: absolute(mount.path, 'runtime.sbx.mounts'),
      })),
      env: expandedEnv(config.runtime.sbx.env, 'runtime.sbx.env'),
      claude_home: absolute(config.runtime.sbx.claude_home, 'runtime.sbx.claude_home'),
    },
  };
  const openai = config.providers.openai ?? OpenAIConfig.parse({});
  const providers: ProvidersSettings = {
    anthropic: config.providers.anthropic ?? AnthropicConfig.parse({}),
    openai: { ...openai, home: absolute(openai.home, 'providers.openai.home') },
  };
  const configured = ProviderName.options.filter((name) => config.providers[name] !== undefined);
  const scenario = config.scenario && {
    ...config.scenario,
    cwd: absolute(config.scenario.cwd ?? '.', 'scenario.cwd'),
    env: expandedEnv(config.scenario.env, 'scenario.env'),
  };
  const supervisor = config.supervisor && {
    ...config.supervisor,
    path: absolute(config.supervisor.path, 'supervisor.path'),
  };
  if (supervisor !== null) {
    if (!existsSync(supervisor.path) || !statSync(supervisor.path).isFile())
      throw new ConfigError(`supervisor.path: ${supervisor.path} not found`);
    const problem = supervisor.prompt === undefined ? null : new Templates(baseDir).check(supervisor.prompt);
    if (problem) throw new ConfigError(`supervisor: ${problem}`);
  }
  const skills = config.skills && { root: absolute(config.skills.root, 'skills.root') };
  return { ...config, skills, scenario, runtime, providers, configured, supervisor, path, baseDir };
}

/** The variables of a yaml mapping with their `$VARS` expanded; an unset one is refused. */
function expandedEnv(env: Readonly<Record<string, string>>, where: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => {
      const expanded = expandVars(value);
      if (expanded.includes('$')) {
        throw new ConfigError(`${where}.${key}: ${JSON.stringify(value)} uses an unset variable`);
      }
      return [key, expanded];
    }),
  );
}

/** `~` and `$VAR` / `${VAR}`; an unset variable stays as written (callers refuse it). */
export function expand(value: string): string {
  const home = value === '~' || value.startsWith('~/') ? homedir() + value.slice(1) : value;
  return expandVars(home);
}

function expandVars(value: string): string {
  return value.replace(
    /\$(\w+)|\$\{(\w+)\}/g,
    (whole, a: string | undefined, b: string | undefined) => process.env[a ?? b ?? ''] ?? whole,
  );
}
