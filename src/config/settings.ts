/**
 * Process-level configuration: `musher.yaml` plus this invocation's flags. Per-run data lives in the run's state.
 * The state dir is `~/.musher` (`MUSHER_STATE_DIR` overrides). The config — the scenario — is `--config`, else
 * `$MUSHER_CONFIG`, else `~/.musher/musher.yaml` (a link to a scenario's); a directory means its `musher.yaml`.
 */

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { CONFIG_FILE, ConfigError, loadConfig, type LoadedConfig } from './model.ts';

function stateDir(): string {
  return process.env.MUSHER_STATE_DIR || join(homedir(), '.musher');
}

function defaultConfigPath(): string {
  return join(homedir(), '.musher', CONFIG_FILE);
}

/** The scenario's `musher.yaml`: the given path, `$MUSHER_CONFIG` or the default; a directory → its `musher.yaml`. */
function configPath(given: string | null = null): string {
  const path = given || process.env.MUSHER_CONFIG || defaultConfigPath();
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ? join(path, CONFIG_FILE) : path;
}

export interface Settings {
  stateDir: string;
  config: LoadedConfig;
  params: Readonly<Record<string, unknown>>; // the config's, overridden by --set
  dryRun: boolean;
  baseRef: string | null; // --base
  skip: readonly string[]; // --skip: node ids
}

export interface SettingsOverrides {
  set?: readonly string[]; // --set name=value (a yaml value)
  dryRun?: boolean;
  baseRef?: string | null;
  skip?: readonly string[];
}

/** `frontend`: the keys of musher.yaml its frontend reads itself (`loadConfig`). */
export function loadSettings(
  path: string | null = null,
  overrides: SettingsOverrides = {},
  frontend: readonly string[] = [],
): Settings {
  const config = loadConfig(configPath(path), frontend);
  return settingsOf(config, overrides);
}

export function settingsOf(config: LoadedConfig, overrides: SettingsOverrides = {}, dir = stateDir()): Settings {
  return {
    stateDir: dir,
    config,
    params: { ...config.params, ...parseSet(overrides.set ?? []) },
    dryRun: overrides.dryRun ?? false,
    baseRef: overrides.baseRef ?? null,
    skip: [...(overrides.skip ?? [])],
  };
}

/** `--set name=value` pairs; the value is read as yaml (`--set mr.draft=true` is a string key `mr.draft`). */
export function parseSet(pairs: readonly string[]): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    if (at <= 0) throw new ConfigError(`--set ${JSON.stringify(pair)}: name=value`);
    params[pair.slice(0, at).trim()] = parse(pair.slice(at + 1)) ?? '';
  }
  return params;
}

/** Canned dry-run answers next to the config: `musher.yaml` → `musher.dry-run.yaml`. */
export function dryRunScriptPath(config: LoadedConfig): string {
  return join(config.baseDir, 'musher.dry-run.yaml');
}
