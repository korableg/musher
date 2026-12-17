import { readdirSync } from 'node:fs';
import { join } from 'node:path';

export interface CodexHealthCheck {
  check: string;
  ok: boolean;
  detail: string;
  warning?: boolean;
}

export async function codexHealth(home: string): Promise<CodexHealthCheck[]> {
  const checks: CodexHealthCheck[] = [];
  try {
    const backups = readdirSync(join(home, 'db-backups'), { withFileTypes: true }).filter((entry) =>
      entry.isDirectory(),
    );
    checks.push({
      check: 'codex recovery backups',
      ok: true,
      warning: backups.length > 0,
      detail: backups.length
        ? `${backups.length} recovery backup folder(s) in ${join(home, 'db-backups')}; historical recovery evidence, not a current integrity failure`
        : 'no recovery backup folders found',
    });
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    checks.push({
      check: 'codex recovery backups',
      ok: missing,
      detail: missing ? 'no recovery backup directory found' : 'backup directory could not be read',
    });
  }
  return checks;
}
