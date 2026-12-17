import { CLAUDE_TOKENS } from '../config/env.ts';
import { runtimeEnvironment, type RuntimeEnvironment } from '../core/runtime_environment.ts';

type Variables = Readonly<Record<string, string>>;

export class PlainClaudeCredentialsError extends Error {
  constructor() {
    super('Claude credentials must be supplied as secrets');
  }
}

export function rejectPlainClaudeCredentials(env: Variables): void {
  if (CLAUDE_TOKENS.some((key) => Object.hasOwn(env, key))) throw new PlainClaudeCredentialsError();
}

interface LaunchSources {
  shared?: Variables; // VM creation, including the other provider's home
  plain: Variables; // --env NAME=VALUE
  byName: Variables; // command-specific --env NAME
  secrets: readonly string[];
  scenario?: RuntimeEnvironment;
}

/** Validate every source before VM creation. Only non-sensitive variables may appear in argv. */
export function launchEnvironment({ shared = {}, plain, byName, secrets, scenario }: LaunchSources) {
  const overlay = runtimeEnvironment(scenario?.env ?? {}, scenario?.secret ?? {});
  for (const env of [shared, plain, overlay.env]) rejectPlainClaudeCredentials(env);

  const sources = [shared, plain, byName];
  // sbx interprets an embedded "=" as a literal value even for variables passed by name.
  if (sources.some((env) => Object.keys(env).some((key) => key.includes('='))))
    throw new Error('invalid sandbox environment variable name');
  const supplied = (key: string) => sources.some((env) => Object.hasOwn(env, key));
  const reserved = 'CODEX_SQLITE_HOME';
  if (
    secrets.includes(reserved) ||
    supplied(reserved) ||
    Object.hasOwn(overlay.env, reserved) ||
    Object.hasOwn(overlay.secret, reserved)
  )
    throw new Error(`${reserved} is reserved for the sandbox of this run`);

  for (const key of secrets) {
    if (supplied(key)) throw new Error(`runtime environment must not override secret ${key}`);
  }
  for (const key of [...Object.keys(overlay.env), ...Object.keys(overlay.secret)]) {
    if (secrets.includes(key) || supplied(key))
      throw new Error('scenario runtime environment conflicts with launch environment');
  }

  return {
    plain: { ...plain, ...overlay.env },
    byName: {
      ...byName,
      ...Object.fromEntries(secrets.map((key) => [key, process.env[key] ?? ''])),
      ...overlay.secret,
    },
  };
}
