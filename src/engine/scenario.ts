/**
 * Where the engine gets its scenario: the process of `scenario:` in musher.yaml — spawned with the config's command,
 * cwd and env (its output into the agents' log), its settings in env vars and serving on a socket under
 * `<state dir>/run/` — `describe`d once; then every start/resume drives its run through a session of its own (`run`:
 * the `Run` stream), one after another on the same process (a crashed one replaced), until `close()`.
 */

import { join } from 'node:path';
import { DEFAULT_SCENARIO_TIMEOUT_S } from '../config/model.ts';
import type { Settings } from '../config/settings.ts';
import { errorMessage } from '../core/errors.ts';
import type { LogScope } from '../core/process_log.ts';
import { ScenarioClient } from '../scenario/client.ts';
import type { JsonObject, ScenarioSettings } from '../scenario/protocol.ts';
import { ScenarioSession, type ScenarioPeer } from '../scenario/session.ts';
import { describedOf, type Described } from '../scenario/visit.ts';
import { FlowError } from './errors.ts';
import { AGENTS_LOG } from './runners.ts';

/** A scenario's session, what it described, and its end. */
export interface LoadedScenario {
  session: ScenarioSession;
  described: Described;
  close(): Promise<void>;
}

/** Scenario processes of this musher process: each its own socket (a crashed one is replaced). */
let sockets = 0;

/**
 * The scenario started and described: by default the process of musher.yaml's `scenario:`, else `connect`'s peer (a
 * test's scenario in-process). Anything that fails on the way is a `FlowError` naming the command.
 */
export async function loadScenario(
  settings: Settings,
  connect?: () => ScenarioPeer,
  redact?: (text: string) => string,
  logScope?: () => LogScope,
): Promise<LoadedScenario> {
  const session = connect
    ? new ScenarioSession({ connect, timeout: settings.config.scenario?.timeout ?? DEFAULT_SCENARIO_TIMEOUT_S })
    : scenarioSession(settings, redact, logScope);
  try {
    await session.open();
    return { session, described: describedOf(await session.describe()), close: () => session.close() };
  } catch (error) {
    await session.close();
    const who = connect ? 'scenario' : commandOf(settings);
    throw new FlowError(`${who}: ${errorMessage(error)}`, { cause: error });
  }
}

/** The session with the process of musher.yaml's `scenario:` (not started yet: `open()` does). */
function scenarioSession(
  settings: Settings,
  redact?: (text: string) => string,
  logScope?: () => LogScope,
): ScenarioSession {
  const { config } = settings;
  const scenario = config.scenario;
  if (scenario === null)
    throw new FlowError(`${config.path}: no scenario: — the process that describes the flows (see examples/hello)`);
  const run: ScenarioSettings = {
    config_dir: config.baseDir,
    state_dir: settings.stateDir,
    dry_run: settings.dryRun,
    params: { ...settings.params } as JsonObject,
  };
  return new ScenarioSession({
    connect: () => {
      const base = join(settings.stateDir, 'run', `scenario-${process.pid}-${++sockets}`);
      return ScenarioClient.spawn({
        argv: scenario.command,
        cwd: scenario.cwd ?? config.baseDir,
        env: scenarioEnvironment(settings, scenario.env),
        socketPath: `${base}.sock`,
        settings: run,
        logPath: join(settings.stateDir, AGENTS_LOG),
        logScope,
        redact,
      });
    },
    timeout: scenario.timeout,
  });
}

export function scenarioEnvironment(
  settings: Settings,
  overrides: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const sbx = settings.config.runtime.sbx;
  const reserved = new Set([
    ...Object.keys(sbx.env),
    ...sbx.secrets,
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'CODEX_SQLITE_HOME',
    'GIT_OPTIONAL_LOCKS',
    'GIT_AUTHOR_NAME',
    'GIT_COMMITTER_NAME',
    'GIT_AUTHOR_EMAIL',
    'GIT_COMMITTER_EMAIL',
  ]);
  return { ...process.env, ...overrides, MUSHER_SCENARIO_RESERVED_ENV: JSON.stringify([...reserved].sort()) };
}

function commandOf(settings: Settings): string {
  return `scenario ${(settings.config.scenario?.command ?? []).join(' ')}`;
}
