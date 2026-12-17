import type { Database } from 'bun:sqlite';
import * as migrations from '@zihaolam/bun-sqlite-migrations';

// v1.0.3 uses extensionless ESM re-exports in its .d.ts. Keep the NodeNext workaround local.
type Migration = { version: number; name: string; up: string[]; down: string };
const { getMigrations, migrate, MIGRATIONS_TABLE } = migrations as {
  getMigrations: (directory: string) => Migration[];
  migrate: (db: Database, migrations: Migration[], version: number) => void;
  MIGRATIONS_TABLE: string;
};

declare const MUSHER_MIGRATIONS: string | undefined;

export const MIGRATIONS: Migration[] =
  typeof MUSHER_MIGRATIONS === 'string' ? JSON.parse(MUSHER_MIGRATIONS) : getMigrations(import.meta.dirname);
export const SCHEMA_VERSION = MIGRATIONS.length;

if (!SCHEMA_VERSION) throw new Error('No SQLite migrations found');
for (const [index, migration] of MIGRATIONS.entries()) {
  const prefix = String(index + 1).padStart(3, '0') + '_';
  if (!migration.name.startsWith(prefix) || !migration.up.length)
    throw new Error(`Expected nonempty migration ${prefix}*.sql, got ${migration.name}`);
}

function schema(db: Database, path: string) {
  const exists = (name: string) => db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
  const versions = exists('schema_version')
    ? (db.query('SELECT version FROM schema_version LIMIT 2').all() as { version: number }[])
    : [];
  const version = versions[0] ? versions[0].version : 0;
  if (versions.length > 1 || !Number.isSafeInteger(version) || version < 0)
    throw new Error(`${path}: invalid schema_version`);
  if (version > SCHEMA_VERSION)
    throw new Error(`${path}: schema version ${version} is newer than this musher's ${SCHEMA_VERSION}`);

  const { user_version } = db.query('PRAGMA user_version').get() as { user_version: number };
  if (user_version !== 0) throw new Error(`${path}: unexpected SQLite user_version ${user_version}`);
  const tracked = !!exists(MIGRATIONS_TABLE);
  if (tracked) {
    const rows = db.query(`SELECT name FROM ${MIGRATIONS_TABLE} ORDER BY name`).all() as { name: string }[];
    if (rows.length !== version || rows.some(({ name }, i) => name !== MIGRATIONS[i]?.name))
      throw new Error(`${path}: migration history conflicts with schema_version ${version}`);
  }
  return { version, tracked };
}

export function upgrade(db: Database, path: string): void {
  const current = db.transaction(() => schema(db, path)).deferred();
  if (current.tracked && current.version === SCHEMA_VERSION) return;
  db.transaction(() => {
    const { version, tracked } = schema(db, path);
    if (tracked && version === SCHEMA_VERSION) return;
    // The library seeds its filename history from user_version once and resets it to zero.
    if (!tracked && version > 0) db.exec(`PRAGMA user_version = ${version}`);
    // Only the latest target is allowed. The version and name checks above rule out a downgrade.
    migrate(db, MIGRATIONS, SCHEMA_VERSION);
    db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    db.exec('DELETE FROM schema_version');
    db.query('INSERT INTO schema_version (version) VALUES (?)').run(SCHEMA_VERSION);
  }).immediate();
}
