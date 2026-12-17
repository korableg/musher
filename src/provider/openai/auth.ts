import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface CodexAuthStatus {
  ok: boolean;
  detail: string;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function present(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function expires(token: string): number | null {
  try {
    const body: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    const exp = record(body).exp;
    return typeof exp === 'number' && Number.isFinite(new Date(exp * 1000).getTime()) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

export function codexAuthStatus(home: string, now = Date.now()): CodexAuthStatus {
  let auth: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      return { ok: false, detail: `Codex auth.json in ${home} must be an object` };
    auth = record(parsed);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      detail:
        code === 'ENOENT'
          ? `no Codex login for musher in ${home}: run \`mkdir -p ${home} && CODEX_HOME=${home} codex login\``
          : `Codex auth.json in ${home} is unreadable or invalid JSON`,
    };
  }
  const mode = auth.auth_mode;
  if (mode !== undefined && mode !== 'chatgpt' && mode !== 'apikey')
    return { ok: false, detail: `unsupported Codex auth mode in ${home}; use codex login with this CODEX_HOME` };
  if (mode !== 'chatgpt' && present(auth.OPENAI_API_KEY))
    return { ok: true, detail: `API key credentials present in ${home}; not remotely verified` };
  const tokens = record(auth.tokens);
  if (mode === 'apikey' || !present(tokens.access_token))
    return { ok: false, detail: `Codex credentials missing in ${home}; use codex login with this CODEX_HOME` };
  const expiry = expires(tokens.access_token);
  const refreshable = present(tokens.refresh_token);
  if (expiry !== null && expiry <= now && !refreshable)
    return {
      ok: false,
      detail: `Codex access token expired and no refresh token is present in ${home}; use codex login with this CODEX_HOME`,
    };
  const state =
    expiry === null
      ? 'access token expiry unknown'
      : expiry <= now
        ? 'access token expired; Codex can attempt refresh'
        : `access token expires ${new Date(expiry).toISOString()}`;
  return { ok: true, detail: `ChatGPT credentials present in ${home}; ${state}; not remotely verified` };
}
