import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_TOKENS } from '../config/env.ts';
import type { ProviderName } from '../config/model.ts';
import type { Settings } from '../config/settings.ts';
import { errorMessage } from '../core/errors.ts';
import type { RuntimeEnvironment } from '../core/runtime_environment.ts';
import { resolvePlugins } from '../provider/anthropic/plugins.ts';
import { codexAuthStatus } from '../provider/openai/auth.ts';
import { codexHealth } from '../runtime/codex_health.ts';
import { PlainClaudeCredentialsError, rejectPlainClaudeCredentials } from '../runtime/environment.ts';
import {
  checkSbxNetworkPolicy,
  removeRunSandbox,
  sandboxLocation,
  sbxCli,
  SbxRuntime,
  type SbxCall,
} from '../runtime/sbx.ts';
import { MAX_SOCKET_PATH, ScenarioSocketPathTooLong } from '../scenario/client.ts';
import type { RunSession } from '../scenario/run_session.ts';
import type { ScenarioPeer } from '../scenario/session.ts';
import { FlowError } from './errors.ts';
import { loadScenario, type LoadedScenario } from './scenario.ts';

interface DoctorCheck {
  check: string;
  ok: boolean;
  detail: string;
  warning?: boolean;
  checked?: boolean;
  flows?: readonly string[];
}

export interface DoctorOptions {
  scenarioOnly?: boolean;
  sbxCall?: SbxCall;
  installedPlugins?: string; // Claude Code's plugin registry (tests)
  connectScenario?: () => ScenarioPeer;
}

class DoctorSandboxCleanupError extends Error {}

export async function doctor(settings: Settings, opts: DoctorOptions = {}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  let scratch: string | undefined;
  let scenario: LoadedScenario | undefined;
  let scenarioFailed = false;
  try {
    if (opts.scenarioOnly) {
      scenario = await loadScenario(settings, opts.connectScenario);
    } else if (settings.config.scenario || opts.connectScenario) {
      try {
        scratch = mkdtempSync(join(tmpdir(), 'm-'));
        const isolated = { ...settings, stateDir: scratch, dryRun: false };
        scenario = await loadScenario(isolated, opts.connectScenario, () => '');
      } catch (error) {
        scenarioFailed = true;
        // A process or RPC error may include credentials. Report only known local causes.
        const detail = !scratch
          ? 'could not create a temporary directory for doctor. Check TMPDIR and its permissions'
          : error instanceof FlowError && error.cause instanceof ScenarioSocketPathTooLong
            ? `doctor socket path exceeds ${MAX_SOCKET_PATH} bytes. Set TMPDIR to a shorter path`
            : 'could not start or describe the scenario. Run musher doctor --scenario for details';
        checks.push({ check: 'scenario', ok: false, detail });
      }
    } else {
      checks.push({ check: 'scenario', ok: true, checked: false, detail: 'not checked: no scenario configured' });
    }
    if (scenario) {
      const flows = Object.keys(scenario.described.flows);
      checks.push({ check: 'scenario', ok: true, detail: 'Describe succeeded', flows });
    }
    if (!opts.scenarioOnly) checks.push(...(await environmentChecks(settings, opts, scenario, scenarioFailed)));
  } finally {
    try {
      await scenario?.close();
    } catch {
      checks.push({ check: 'scenario cleanup', ok: false, detail: 'could not close the scenario' });
    }
    if (scratch) {
      try {
        rmSync(scratch, { recursive: true, force: true });
      } catch {
        checks.push({ check: 'scenario cleanup', ok: false, detail: `could not remove ${scratch}` });
      }
    }
  }
  return checks;
}

async function environmentChecks(
  settings: Settings,
  opts: DoctorOptions,
  scenario: LoadedScenario | undefined,
  scenarioFailed: boolean,
): Promise<DoctorCheck[]> {
  const { config } = settings;
  const checks: DoctorCheck[] = [];
  const row = (check: string, ok: boolean, detail: string) => checks.push({ check, ok, detail });
  const attempt = (check: string, work: () => string) => {
    try {
      row(check, true, work());
    } catch (error) {
      row(check, false, errorMessage(error));
    }
  };

  const providers = new Set<ProviderName>([
    ...config.configured,
    ...(config.supervisor === null ? [] : [config.supervisor.provider]),
  ]);
  row('providers', true, [...providers].sort().join(', ') || 'none under providers: in musher.yaml');

  const call = opts.sbxCall ?? sbxCli(config.runtime.sbx.binary);
  let sbxReady = false;
  try {
    const found = await call(['version']);
    row('sbx', found.code === 0, found.out.trim().slice(0, 200));
    if (found.code === 0) {
      try {
        await checkSbxNetworkPolicy(call, config.runtime.sbx.secrets);
        row('sbx network policy', true, 'initialized');
        sbxReady = true;
      } catch (error) {
        row('sbx network policy', false, errorMessage(error));
      }
      checks.push({
        check: 'sbx launch prerequisites',
        ok: true,
        checked: false,
        detail: 'not checked: guest CLIs, workspace mounts and credentials beyond the provider checks',
      });
    }
  } catch (error) {
    row('sbx', false, errorMessage(error));
  }

  if (providers.has('anthropic')) {
    if (!sbxReady) {
      checks.push({ check: 'claude login', ok: true, checked: false, detail: 'not checked: sbx is unavailable' });
    } else if (scenarioFailed) {
      checks.push({ check: 'claude login', ok: true, checked: false, detail: 'not checked: scenario check failed' });
    } else {
      try {
        checks.push(await claudeInSandbox(settings, call, scenario));
      } catch (error) {
        row(
          'claude login',
          false,
          error instanceof DoctorSandboxCleanupError ? error.message : 'could not initialize the doctor sandbox',
        );
      }
    }
    attempt('plugins', () => {
      const dirs = resolvePlugins(config.providers.anthropic.plugins, opts.installedPlugins);
      const missing = dirs.filter((dir) => !existsSync(dir));
      if (missing.length) throw new Error(`no plugin dir: ${missing.join(', ')}`);
      return dirs.join(', ') || 'none';
    });
  }
  if (providers.has('openai')) {
    const home = config.providers.openai.home;
    const auth = codexAuthStatus(home);
    row('codex login', auth.ok, auth.detail);
    checks.push({
      check: 'codex remote auth',
      ok: true,
      checked: false,
      detail: 'not checked; local credential validation does not verify login or refresh with the provider',
    });
    checks.push({
      check: 'codex SQLite',
      ok: true,
      checked: false,
      detail: 'isolated per run inside sbx via CODEX_SQLITE_HOME; guest database integrity not checked',
    });
    checks.push(...(await codexHealth(home)));
  }

  row('execution', true, 'agent and scenario exec commands run inside sbx; internal Git operations stay on the host');
  return checks;
}

const CLAUDE_CHECK = CLAUDE_TOKENS.map((name) => `if [ -n "\${${name}:-}" ]; then printf '%s\\n' ${name}; fi`).join(
  '\n',
);

async function claudeInSandbox(settings: Settings, call: SbxCall, scenario?: LoadedScenario): Promise<DoctorCheck> {
  const check = 'claude login';
  const config = { ...settings.config.runtime.sbx, mounts: [] };
  if (!config.template) return { check, ok: false, detail: 'runtime.sbx.template is required to check Claude in sbx' };
  const stateDir = mkdtempSync(join(tmpdir(), 'm-'));
  const run = { id: 'doctor', stateDir, repo: stateDir };
  let session: RunSession | undefined;
  let overlay: RuntimeEnvironment = { env: {}, secret: {} };
  let pending = 'could not read the scenario runtime environment for the sbx check';
  const runtime = new SbxRuntime(config, { run, runtimeEnvironment: async () => overlay }, call);
  try {
    rejectPlainClaudeCredentials(config.env);
    if (scenario) {
      session = await scenario.session.run({
        run: run.id,
        flow: scenario.described.default,
        input: { request: '', repo: settings.config.baseDir },
      });
      // Read the initial envelope before accepting any action or checkpoint.
      overlay = await session.runtimeEnvironment();
    }

    pending = 'could not check Claude credentials inside sbx';
    const launch = await runtime.command(run.repo, {}, new AbortController().signal);
    const probed = await call(launch.argv(['sh', '-c', CLAUDE_CHECK]).slice(1), launch.env);
    if (probed.code !== 0) return { check, ok: false, detail: `${pending} (exit code ${probed.code})` };
    const output = new Set(probed.out.split(/\r?\n/).map((line) => line.trim()));
    const present = CLAUDE_TOKENS.filter((name) => output.has(name));
    return present.length
      ? { check, ok: true, detail: `${present.join(', ')} inside sbx` }
      : { check, ok: false, detail: `no ${CLAUDE_TOKENS.join(' or ')} inside sbx` };
  } catch (error) {
    // A scenario or a failing exec may return credentials in its diagnostics.
    return { check, ok: false, detail: error instanceof PlainClaudeCredentialsError ? error.message : pending };
  } finally {
    try {
      await session?.end();
    } finally {
      await cleanup();
    }
  }

  async function cleanup() {
    try {
      await runtime.stop();
      await removeRunSandbox(config, run, call);
    } catch {
      const { name, manifest } = sandboxLocation(run);
      throw new DoctorSandboxCleanupError(`could not remove doctor sandbox ${name} (ownership: ${manifest})`);
    }
    rmSync(stateDir, { recursive: true, force: true });
  }
}
