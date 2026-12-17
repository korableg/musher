import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { doctorLines } from '../src/cli/commands.ts';
import { MusherConfig, resolveConfig } from '../src/config/model.ts';
import { settingsOf } from '../src/config/settings.ts';
import { codexAuthStatus } from '../src/provider/openai/auth.ts';
import { codexHealth } from '../src/runtime/codex_health.ts';
import { tempDir } from './toy.ts';

const now = Date.UTC(2026, 10, 19);
function token(exp: number): string {
  return `header.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.signature`;
}

test('auth validation rejects missing, malformed and empty credentials without leaking contents', () => {
  const home = tempDir();
  expect(codexAuthStatus(home, now).ok).toBe(false);
  const path = join(home, 'auth.json');
  for (const body of [
    '{"secret":"do-not-log",',
    '{}',
    '[]',
    'null',
    '{"auth_mode":"apikey"}',
    '{"auth_mode":"unknown","OPENAI_API_KEY":"do-not-log"}',
  ]) {
    writeFileSync(path, body);
    const status = codexAuthStatus(home, now);
    expect(status.ok).toBe(false);
    expect(status.detail).not.toContain('do-not-log');
  }
  mkdirSync(join(home, 'directory-auth'));
  expect(codexAuthStatus(join(home, 'directory-auth'), now).ok).toBe(false);
});

test('doctor renders unchecked remote auth and historical recovery backups separately from local credential validation', async () => {
  const home = tempDir();
  writeFileSync(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'private-key' }));
  mkdirSync(join(home, 'db-backups', 'saved'), { recursive: true });
  const config = resolveConfig(MusherConfig.parse({ providers: { openai: { home } } }), home);
  const result = await doctorLines(settingsOf(config, {}, home), {
    sbxCall: async () => ({ code: 0, out: 'sbx fixture' }),
  });
  const lines = result.lines.map((line) => Bun.stripANSI(line));
  expect(result.ok).toBe(true);
  expect(lines.find((line) => line.includes('codex remote auth'))).toMatch(/^· /);
  expect(lines.find((line) => line.includes('codex SQLite'))).toMatch(/^· .*CODEX_SQLITE_HOME/);
  expect(lines.find((line) => line.includes('codex recovery backups'))).toMatch(/^! /);
  expect(lines.find((line) => line.includes('codex login'))).toContain('not remotely verified');
  expect(lines.join('\n')).not.toContain('private-key');
});

test('API key and ChatGPT auth are locally validated without pretending remote readiness', () => {
  const home = tempDir();
  const path = join(home, 'auth.json');
  for (const auth of [
    { auth_mode: 'apikey', OPENAI_API_KEY: 'private-key' },
    { OPENAI_API_KEY: 'legacy-key' },
    { auth_mode: 'chatgpt', tokens: { access_token: token(now / 1000 + 60) } },
    { tokens: { access_token: 'opaque-token', refresh_token: 'private-refresh' } },
  ]) {
    writeFileSync(path, JSON.stringify(auth));
    expect(codexAuthStatus(home, now)).toMatchObject({
      ok: true,
      detail: expect.stringContaining('not remotely verified'),
    });
    expect(codexAuthStatus(home, now).detail).not.toContain('private-');
  }
});

test('expired access token remains usable for provider refresh, but expiry alone is not proof of a login', () => {
  const home = tempDir();
  const path = join(home, 'auth.json');
  writeFileSync(path, JSON.stringify({ tokens: { access_token: token(now / 1000 - 60), refresh_token: 'refresh' } }));
  expect(codexAuthStatus(home, now)).toMatchObject({
    ok: true,
    detail: expect.stringContaining('Codex can attempt refresh'),
  });
  writeFileSync(path, JSON.stringify({ tokens: { access_token: token(now / 1000 - 60) } }));
  expect(codexAuthStatus(home, now)).toMatchObject({ ok: false, detail: expect.stringContaining('no refresh token') });
});

test('historical recovery backups warn without claiming current corruption', async () => {
  const home = tempDir();
  mkdirSync(join(home, 'db-backups', 'saved-recovery'), { recursive: true });
  const rows = await codexHealth(home);
  expect(rows).toEqual([
    {
      check: 'codex recovery backups',
      ok: true,
      warning: true,
      detail: expect.stringContaining('historical recovery evidence, not a current integrity failure'),
    },
  ]);
});
