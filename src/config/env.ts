/** musher.yaml's `runtime.sbx.secrets`: host variables the containers get by name (and masked in events). */

/** Secrets that log Claude Code in (`claude setup-token` gives the first). */
export const CLAUDE_TOKENS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'] as const;

/** The named variables musher's own environment has (non-empty), by name; unset ones are left out. */
export function readSecrets(names: readonly string[], env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const secrets: Record<string, string> = {};
  for (const name of names) {
    const value = env[name];
    if (value) secrets[name] = value;
  }
  return secrets;
}
