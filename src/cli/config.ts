/**
 * What musher.yaml says to the CLI and not to the engine: `editor` (what Ctrl+O opens the current worktree in and a
 * form's text is edited in), `status.terminal` (the run's status in the terminal the UI runs in: `terminal.ts`) and
 * `splash` (`run`'s splash before the terminal's view: `splash.ts`). The engine's config leaves these keys to the CLI
 * (`CLI_KEYS`); `MUSHER_STATUS=off` turns the terminal's status off, `MUSHER_SPLASH=off` the splash (tests: the preload
 * of bunfig.toml sets both).
 */

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import { ConfigError } from '../config/model.ts';
import { errorMessage } from '../core/errors.ts';

export const TerminalStatus = z.strictObject({
  title: z.boolean().default(true), // the tab's / window's title (OSC 2), the terminal's own back at the end
  progress: z.boolean().default(true), // the terminal's progress bar (OSC 9;4): busy, paused while waiting, error
  notify: z.enum(['auto', 'osc9', 'osc777', 'osc99']).or(z.literal(false)).default('auto'), // a desktop notification
  bell: z.boolean().default(true), // BEL when it waits for an answer or fails
});
export type TerminalStatus = z.output<typeof TerminalStatus>;

const StatusConfig = z.strictObject({
  // never with --jsonl: stdout is the events
  terminal: TerminalStatus.or(z.literal(false)).default(TerminalStatus.parse({})),
});

/** The CLI's keys of musher.yaml; the rest of the file is the engine's (`z.object`: they are dropped here). */
const CliConfig = z.object({
  // what Ctrl+O opens the current worktree in: `<program> <dir> [its args]` (a GUI editor: started in the background)
  editor: z.string().nullable().default(null),
  status: StatusConfig.default(StatusConfig.parse({})),
  // `run`'s splash in a truecolor terminal: the scene before the run's view (false: straight to the view)
  splash: z.boolean().default(true),
});
type CliConfig = z.output<typeof CliConfig>;

/** The top-level keys of musher.yaml the engine leaves to the CLI (`loadSettings(path, overrides, CLI_KEYS)`). */
export const CLI_KEYS: readonly string[] = Object.keys(CliConfig.shape);

/**
 * The CLI's part of the musher.yaml at `path` (the file the engine's settings came from); `MUSHER_STATUS=off` and
 * `MUSHER_SPLASH=off` win.
 */
export function cliConfig(path: string, env: Readonly<Record<string, string | undefined>> = process.env): CliConfig {
  let config: CliConfig;
  try {
    config = CliConfig.parse(parse(readFileSync(path, 'utf8')) ?? {});
  } catch (error) {
    throw new ConfigError(`${path}: ${errorMessage(error)}`);
  }
  if (env.MUSHER_STATUS === 'off') config = { ...config, status: { terminal: false } };
  if (env.MUSHER_SPLASH === 'off') config = { ...config, splash: false };
  return config;
}
