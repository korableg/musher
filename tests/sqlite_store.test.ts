import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { FlowError } from '../src/engine/errors.ts';
import { newOwner, RunLease, RunLost } from '../src/engine/lease.ts';
import { RunLifecycle } from '../src/engine/lifecycle.ts';
import { MemoryStore } from '../src/engine/memory_store.ts';
import { RunProgress } from '../src/engine/progress.ts';
import { Redactor } from '../src/engine/redact.ts';
import { MIGRATIONS, RUNS_FILE, SCHEMA_VERSION, SqliteStore } from '../src/engine/sqlite_store.ts';
import { type JournalInit, type Owner, type RunRecord, type Store } from '../src/engine/store.ts';
import type { Position, StoredView } from '../src/scenario/visit.ts';
import { fakeToy, passing } from './fake_scenario.ts';
import { STORES, tempDir } from './toy.ts';

function record(id: string): RunRecord {
  return {
    id,
    key: null,
    flow: 'f',
    scenario: null,
    status: 'running',
    ending: null,
    error: null,
    waiting: null,
    skip: ['x'],
    routes: ['a:b:max=1'],
    dry_run: false,
    request: 'do it',
    repo: '/repo',
    worktrees: [],
    remarks: [],
    created: '2026-01-01T00:00:00Z',
    updated: '2026-01-01T00:00:00Z',
  };
}

const at = (node: string): Position => ({ flow: 'f', node, label: null, can_skip: true });
const bytes = (text: string) => new TextEncoder().encode(text);
const VIEW: StoredView = {
  stages: [{ name: 's', mark: 'STAGE_MARK_CURRENT', nodes: [{ id: 'a', mark: 'NODE_MARK_CURRENT' }] }],
  limits: [{ node: 'a', outcome: 'b', taken: 1, max: 2 }],
  summary: { columns: ['item'], rows: [['x']] },
  workspace: null,
};
const WORKTREE = { repo: '/repo', name: 'w', branch: 'b', workdir: '/repo/.worktrees/repo-w-musher', base_commit: 'c' };
const FORM = { node: 'a', title: 'T', blocks: [], questions: [], fields: [], choices: [], default: null };

function legacy(db: Database, version: number): void {
  db.exec(
    MIGRATIONS.slice(0, version)
      .flatMap(({ up }) => up)
      .join('\n'),
  );
  db.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
  db.query('INSERT INTO schema_version VALUES (?)').run(version);
}

test('the library loads every SQL file once in order', () => {
  const dir = join(import.meta.dirname, '../src/engine/migrations');
  const files = readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .sort();
  expect(MIGRATIONS.map(({ name }) => name)).toEqual(files);
  for (const [i, file] of files.entries()) {
    expect(file.startsWith(String(i + 1).padStart(3, '0') + '_')).toBe(true);
    expect(MIGRATIONS[i]?.up.join('\n\n')).toBe(readFileSync(join(dir, file), 'utf8').trim());
  }
});

test('legacy v8 is registered once without replaying SQL or taking a writer lock on later opens', () => {
  const path = join(tempDir('musher-migration-'), RUNS_FILE);
  const old = new Database(path);
  legacy(old, 8);
  old.exec("INSERT INTO runs (id, flow, status, skip, created, updated) VALUES ('r1', 'f', 'done', '[]', 'a', 'b')");
  old.exec("INSERT INTO aliases (key, run, seq) VALUES ('K', 'r1', 1)");
  old.close();
  const first = new SqliteStore(path);
  expect(first.aliasRuns('K')).toEqual(['r1']);
  first.close();
  const db = new Database(path);
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 0 });
  expect(db.query('SELECT version FROM schema_version').get()).toEqual({ version: 8 });
  expect(db.query('SELECT name FROM __migrations__ ORDER BY name').all()).toEqual(
    MIGRATIONS.map(({ name }) => ({ name })),
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    const second = new SqliteStore(path);
    expect(second.version).toBe(8);
    second.close();
  } finally {
    db.exec('ROLLBACK');
    db.close();
  }
});

test('a conflicting history or occupied user_version is refused before migration', () => {
  const path = join(tempDir('musher-migration-'), RUNS_FILE);
  const store = new SqliteStore(path);
  store.close();
  const db = new Database(path);
  db.exec('PRAGMA user_version = 3');
  expect(() => new SqliteStore(path)).toThrow(/user_version/);
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 3 });
  db.exec('PRAGMA user_version = 0');
  db.exec("UPDATE __migrations__ SET name = '008_unknown.sql' WHERE name = '008_dry_run.sql'");
  expect(() => new SqliteStore(path)).toThrow(/history conflicts/);
  expect(db.query('SELECT version FROM schema_version').get()).toEqual({ version: 8 });
  db.close();
});

test('a failure in the last migration rolls the whole upgrade back', () => {
  const path = join(tempDir('musher-migration-'), RUNS_FILE);
  const old = new Database(path);
  legacy(old, 6);
  old.exec('ALTER TABLE runs ADD COLUMN dry_run INTEGER');
  old.close();
  expect(() => new SqliteStore(path)).toThrow(/duplicate column/i);
  const db = new Database(path);
  expect(db.query('SELECT version FROM schema_version').get()).toEqual({ version: 6 });
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 0 });
  expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('journal', '__migrations__')").all()).toEqual([]);
  db.close();
});

test('a fresh file: WAL, the schema at its version, the runs at <stateDir>/runs.sqlite', () => {
  const dir = tempDir('musher-sql-');
  const store = SqliteStore.open(dir);
  expect(store.path).toBe(join(dir, RUNS_FILE));
  expect(store.version).toBe(SCHEMA_VERSION);
  expect(SCHEMA_VERSION).toBe(8);
  store.close();
  const db = new Database(join(dir, RUNS_FILE));
  expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  const tables = [
    '__migrations__',
    'aliases',
    'attachments',
    'checkpoints',
    'effects',
    'journal',
    'progress',
    'runs',
    'schema_version',
  ];
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()).toEqual(
    tables.map((name) => ({ name })),
  );
  db.prepare('UPDATE schema_version SET version = ?').run(SCHEMA_VERSION + 1);
  db.close();
  expect(() => SqliteStore.open(dir)).toThrow(/newer than this musher's/);
});

test.each(STORES)('%s: aliases commit or roll back with their checkpoint, including the first one', (kind) => {
  const store: Store = kind === 'sqlite' ? SqliteStore.open(tempDir()) : new MemoryStore();
  const insert = store.addAlias.bind(store);
  store.addAlias = (key, run) => {
    insert(key, run);
    if (key === 'broken') throw new Error('alias failure');
  };
  const create = (key: string) => store.createRun({ ...record('r'), key }, bytes('zero'), at('a'), VIEW);
  const commit = (key: string) => store.commit('r', 'a', bytes('one'), at('b'), VIEW, { key });
  try {
    expect(() => create('broken')).toThrow('alias failure');
    expect(store.getRun('r')).toBeUndefined();
    expect(store.aliasRuns('broken')).toEqual([]);
    create('first');
    store.setProgress('r', 'a', 'saved', 42);
    expect(() => commit('broken')).toThrow('alias failure');
    expect(store.lastCheckpoint('r')?.seq).toBe(0);
    expect(store.getRun('r')?.key).toBe('first');
    expect(store.getProgress('r', 'a', 'saved')).toBe(42);
    expect(store.aliasRuns('broken')).toEqual([]);
    commit('second');
    expect(store.aliasRuns('first')).toEqual(['r']);
    expect(store.aliasRuns('second')).toEqual(['r']);
  } finally {
    store.close();
  }
});

test.each(STORES)('%s: a failed resume or answer journal append preserves the previous replay state', (kind) => {
  const store: Store = kind === 'sqlite' ? SqliteStore.open(tempDir()) : new MemoryStore();
  const waiting = { node: 'a', key: 'ask:1', form: FORM };
  store.createRun({ ...record('r'), status: 'waiting', waiting }, bytes('zero'), at('a'), VIEW);
  store.setProgress('r', 'a', waiting.key, { form: FORM });
  const lease = RunLease.acquire(store, 'r');
  const lifecycle = new RunLifecycle(lease, new Redactor());
  const progress = new RunProgress(lease, 'a', new Redactor());
  try {
    const decision = { choice: null, answers: [], values: {}, comment: null };
    const update = store.updateRun.bind(store);
    store.updateRun = (...args) => {
      update(...args);
      throw new Error('write failure');
    };
    expect(() => lifecycle.resume('waiting', 'a', waiting, decision)).toThrow('write failure');
    expect(store.getProgress('r', 'a', waiting.key)).toEqual({ form: FORM });
    expect(store.getRun('r')).toMatchObject({ status: 'waiting', waiting });
    expect(store.journal('r')).toEqual([]);
    store.updateRun = update;
    lifecycle.resume('waiting', 'a', waiting, decision);
    expect(store.getProgress('r', 'a', waiting.key)).toEqual({ form: FORM, decision });
    expect(store.journal('r').map((entry) => entry.body.kind)).toEqual(['form', 'resumed']);
    const call = { label: 'x', ordinal: 1 };
    progress.session(call, 's');
    store.appendJournal = () => {
      throw new Error('journal failure');
    };
    expect(() =>
      progress.answer(
        call,
        { value: {}, sessionId: 's', text: '', costUsd: null },
        { kind: 'agent', label: 'x', agent: 'x', resume_prompt: null, prompt: 'p', answer: {} },
        false,
      ),
    ).toThrow('journal failure');
    expect(store.getProgress('r', 'a', 'agent-call:["x",1]')).toEqual({ session: 's' });
    store.claim('r', newOwner(), () => false);
    expect(() => lifecycle.interrupt()).toThrow(RunLost);
    expect(() => lease.write(() => store.deleteRun('r'))).toThrow(RunLost);
    expect(store.getRun('r')?.status).toBe('running');
  } finally {
    lease.release();
    store.close();
  }
});

test('runs, checkpoints (their data as bytes), worktrees, progress, effects and aliases survive a reopen', () => {
  const dir = tempDir('musher-sql-');
  const store = SqliteStore.open(dir);
  store.createRun(record('r1'), bytes('zero'), at('a'), VIEW);
  store.setProgress('r1', 'a', 'agent:x', { session: 'anthropic:s' });
  store.setEffect('r1', 'commit:x', { status: 'intent', result: null });
  store.addAlias('K-1', 'r1');
  store.addWorktree('r1', WORKTREE);
  store.addWorktree('r1', { ...WORKTREE, workdir: '/elsewhere' }); // the same repo and branch: nothing changes
  store.updateRun('r1', { status: 'waiting', waiting: { node: 'a', key: 'ask:1', form: FORM }, remarks: ['r'] });
  store.close();

  const again = SqliteStore.open(dir);
  expect(again.getRun('r1')).toMatchObject({
    status: 'waiting',
    skip: ['x'],
    routes: ['a:b:max=1'],
    dry_run: false,
    request: 'do it',
    repo: '/repo',
    worktrees: [WORKTREE],
    remarks: ['r'],
    waiting: { node: 'a', key: 'ask:1', form: { title: 'T' } },
  });
  const checkpoint = again.lastCheckpoint('r1');
  expect(checkpoint).toMatchObject({ seq: 0, node: 'a', position: at('a'), view: VIEW });
  expect(new TextDecoder().decode(checkpoint?.data ?? new Uint8Array())).toBe('zero');
  expect(again.getProgress('r1', 'a', 'agent:x')).toEqual({ session: 'anthropic:s' });
  expect(again.getEffect('r1', 'commit:x')).toEqual({ status: 'intent', result: null });
  expect(again.aliasRuns('K-1')).toEqual(['r1']);
  expect(() => again.addWorktree('ghost', WORKTREE)).toThrow(/no run ghost/);
  again.close();
});

test("a run's mode: a dry run, a live one, one of an older musher (unknown) — the same in both stores, across a reopen", () => {
  const dir = tempDir('musher-sql-');
  const sqlite = SqliteStore.open(dir);
  const memory = new MemoryStore();
  const modes = [
    ['dry', true],
    ['live', false],
    ['old', null],
  ] as const;
  for (const store of [sqlite, memory])
    for (const [id, mode] of modes) store.createRun({ ...record(id), dry_run: mode }, bytes(''), at('a'), VIEW);
  const read = (store: Store) => store.listRuns().map((run) => [run.id, run.dry_run]);

  expect(read(memory)).toEqual([
    ['dry', true],
    ['live', false],
    ['old', null],
  ]);
  expect(read(sqlite)).toEqual(read(memory));
  sqlite.close();
  const again = SqliteStore.open(dir);
  expect(read(again)).toEqual(read(memory));
  again.close();
  const db = new Database(join(dir, RUNS_FILE));
  expect(db.query('SELECT id, dry_run FROM runs ORDER BY rowid').all()).toEqual([
    { id: 'dry', dry_run: 1 },
    { id: 'live', dry_run: 0 },
    { id: 'old', dry_run: null },
  ]);
  db.close();
});

test('a file of version 7 is migrated to 8: its runs read with their mode unknown (null)', () => {
  const dir = tempDir('musher-sql-');
  const old = new Database(join(dir, RUNS_FILE));
  legacy(old, 7);
  old
    .prepare(
      "INSERT INTO runs (id, key, flow, status, skip, routes, request, repo, created, updated) VALUES ('r1', NULL, 'f', 'interrupted', '[]', '[]', 'x', '/repo', ?, ?)",
    )
    .run('2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  old.close();

  const store = SqliteStore.open(dir);

  expect(store.version).toBe(8);
  expect(store.getRun('r1')).toMatchObject({ id: 'r1', status: 'interrupted', request: 'x', dry_run: null });
  store.close();
});

test("commit writes the checkpoint, drops the node's progress, patches the run and adds the journal's entries, or nothing at all", () => {
  const store = SqliteStore.open(tempDir('musher-sql-'));
  const entry = (outcome: string): JournalInit => ({
    node: 'a',
    body: { kind: 'checkpoint', outcome, skipped: false, status: 'next', next: 'b', key: null },
  });
  store.createRun(record('r1'), bytes('0'), at('a'), VIEW, [{ node: null, body: { kind: 'remark', text: 'hi' } }]);
  store.setProgress('r1', 'a', 'k', 1);
  store.setProgress('r1', 'b', 'k', 2);

  store.commit('r1', 'a', bytes('1'), at('b'), VIEW, { status: 'running', key: 'K-2' }, [entry('ok')]);
  expect(store.checkpoints('r1').map((c) => [c.seq, c.node])).toEqual([
    [0, 'a'],
    [1, 'b'],
  ]);
  const progress = [store.getProgress('r1', 'a', 'k'), store.getProgress('r1', 'b', 'k'), store.getRun('r1')?.key];
  expect(progress).toEqual([undefined, 2, 'K-2']);

  store.setProgress('r1', 'b', 'k', 3);
  expect(() => store.commit('ghost', 'b', bytes(''), at('c'), VIEW, {})).toThrow(/no run ghost/);
  // a patch that fails mid-transaction rolls the checkpoint and the journal back and keeps the progress
  const bad = { status: null as unknown as 'done' };
  expect(() => store.commit('r1', 'b', bytes('2'), at('c'), VIEW, bad, [entry('lost')])).toThrow();
  expect(store.lastCheckpoint('r1')?.seq).toBe(1);
  expect(store.getProgress('r1', 'b', 'k')).toBe(3);
  expect(store.journal('r1').map((e) => (e.body.kind === 'checkpoint' ? e.body.outcome : e.body.kind))).toEqual([
    'remark',
    'ok',
  ]);
  const ending = { result: 'done' as const, node: 'b' };
  store.commit('r1', 'b', bytes('3'), null, VIEW, { status: 'done', ending }); // the end: no position
  expect(store.lastCheckpoint('r1')).toMatchObject({ seq: 2, node: 'end', position: null });
  expect(store.getRun('r1')).toMatchObject({ status: 'done', ending });
  store.close();
});

test('a failed journal insert rolls back the status change too', () => {
  for (const store of [new MemoryStore(), SqliteStore.open(tempDir('musher-status-'))]) {
    store.createRun(record('r1'), bytes(''), at('a'), VIEW);
    const bad = { kind: 'failed', error: 1n } as unknown as JournalInit['body'];
    expect(() => store.updateRun('r1', { status: 'failed' }, [{ node: 'a', body: bad }])).toThrow();
    expect(store.getRun('r1')?.status).toBe('running');
    expect(store.journal('r1')).toEqual([]);
    store.close();
  }
});

test('the journal: entries in order with their numbers growing over every run; an unknown run refused', () => {
  const store = SqliteStore.open(tempDir('musher-sql-'));
  store.createRun(record('r1'), bytes(''), at('a'), VIEW);
  store.createRun(record('r2'), bytes(''), at('a'), VIEW);
  store.appendJournal('r1', [{ node: null, body: { kind: 'remark', text: 'one' } }]);
  store.appendJournal('r2', [{ node: 'a', body: { kind: 'failed', error: 'x' } }]);
  store.appendJournal('r1', [
    { node: 'a', body: { kind: 'say', text: 'two', level: 'info' } },
    { node: 'a', body: { kind: 'remark', text: 'three' } },
  ]);

  const journal = store.journal('r1');
  expect(journal.map((e) => [e.node, e.body])).toEqual([
    [null, { kind: 'remark', text: 'one' }],
    ['a', { kind: 'say', text: 'two', level: 'info' }],
    ['a', { kind: 'remark', text: 'three' }],
  ]);
  expect(journal.map((e) => e.seq)).toEqual([1, 3, 4]);
  expect(journal.every((e) => typeof e.ts === 'string')).toBe(true);
  expect(() => store.appendJournal('ghost', [])).toThrow(/no run ghost/);
  store.close();
});

test('aliases keep their order across keys; deleting a run cascades to everything of it', () => {
  const store = SqliteStore.open(tempDir('musher-sql-'));
  for (const id of ['r1', 'r2', 'r3']) store.createRun(record(id), bytes(''), at('a'), VIEW);
  store.addAlias('K', 'r2');
  store.addAlias('L', 'r1');
  store.addAlias('K', 'r1');
  store.addAlias('K', 'r2'); // again: no-op
  expect(store.aliasRuns('K')).toEqual(['r2', 'r1']);
  store.setProgress('r1', 'a', 'k', 1);
  store.setEffect('r1', 'e', { status: 'done', result: 1 });
  store.appendJournal('r1', [{ node: null, body: { kind: 'remark', text: 'x' } }]);

  store.deleteRun('r1');

  const gone = [
    store.getRun('r1'),
    store.lastCheckpoint('r1'),
    store.getProgress('r1', 'a', 'k'),
    store.getEffect('r1', 'e'),
  ];
  expect(gone).toEqual([undefined, undefined, undefined, undefined]);
  expect(store.journal('r1')).toEqual([]);
  expect([store.aliasRuns('K'), store.aliasRuns('L')]).toEqual([['r2'], []]);
  expect(store.listRuns().map((r) => r.id)).toEqual(['r2', 'r3']);
  store.close();
});

test('a file of version 1 is migrated on open: its runs read, with no scenario and no owner; a checkpoint before v4 keeps its old cursor', () => {
  const dir = tempDir('musher-sql-');
  const old = new Database(join(dir, RUNS_FILE));
  legacy(old, 1);
  old
    .prepare(
      'INSERT INTO runs (id, key, flow, fingerprint, status, outcome, error, waiting, skip, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run('r1', 'K-1', 'f', 'fp', 'failed', null, 'x', null, '[]', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  const state = JSON.stringify({ input: { request: 'old one', repo: '/old' } });
  old
    .prepare('INSERT INTO checkpoints (run, seq, node, state, cursor, ts) VALUES (?, ?, ?, ?, ?, ?)')
    .run('r1', 0, 'a', state, JSON.stringify({ node: 'a', counters: {}, stack: [] }), '2026-01-01T00:00:00Z');
  old.close();

  const store = SqliteStore.open(dir);

  expect(store.version).toBe(SCHEMA_VERSION);
  expect(store.getRun('r1')).toMatchObject({
    id: 'r1',
    key: 'K-1',
    scenario: null,
    status: 'failed',
    routes: [],
    dry_run: null, // its mode unknown: resumed either way
    request: 'old one',
    repo: '/old',
    worktrees: [],
    remarks: [],
    ending: null,
  });
  expect(store.getRun('r1')).not.toHaveProperty('fingerprint');
  const checkpoint = store.lastCheckpoint('r1');
  expect(checkpoint).toMatchObject({
    node: 'a',
    position: { node: 'a', counters: {}, stack: [] },
    view: null,
    data: null,
  });
  expect(store.owner('r1')).toBeNull();
  store.close();
});

test("a file of version 4 is migrated to 8: the run's input and worktrees out of its state, the ending, the view's new shape, old forms dropped, the journal, the mode unknown", async () => {
  const dir = tempDir('musher-sql-');
  const old = new Database(join(dir, RUNS_FILE));
  legacy(old, 4);
  const run = old.prepare(
    "INSERT INTO runs (id, key, flow, status, outcome, error, waiting, skip, routes, created, updated) VALUES (?, ?, 'f', ?, ?, NULL, ?, '[]', '[]', ?, ?)",
  );
  const t0 = '2026-01-01T00:00:00Z';
  run.run('stopped', 'K-1', 'done', 'aborted', null, t0, t0);
  run.run('done', null, 'done', null, null, t0, t0);
  run.run('waiting', null, 'waiting', null, JSON.stringify({ node: 'a', key: 'ask:1', form: { ask: [] } }), t0, t0);
  const checkpoint = old.prepare(
    'INSERT INTO checkpoints (run, seq, node, state, position, view, ts) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const state = JSON.stringify({ input: { request: 'R1', repo: '/repo' }, worktrees: [WORKTREE], note: 'x' });
  const position = JSON.stringify({ flow: 'f', node: 'a', label: null, can_skip: true, cursor: { node: 'a' } });
  const stages = [{ name: 's', mark: 'STAGE_MARK_BEHIND', nodes: [] }];
  const oldView = JSON.stringify({
    progress: { stages, detour: null, at: 1, total: 1 },
    limits: [{ label: 'a:b', taken: 1, max: 2 }],
    summary: [{ item: 'x' }],
    vars: { n: 1 },
  });
  checkpoint.run('stopped', 0, 'a', state, position, oldView, t0);
  checkpoint.run('stopped', 1, 'end', state, 'null', oldView, t0);
  checkpoint.run('done', 0, 'b', '{}', position, null, t0);
  checkpoint.run('done', 1, 'end', '{}', 'null', null, t0);
  checkpoint.run('waiting', 0, 'a', state, position, oldView, t0);
  const progress = old.prepare("INSERT INTO progress (run, node, key, value) VALUES ('waiting', 'a', ?, '{}')");
  progress.run('ask:1');
  progress.run('agent:x');
  old.close();

  const store = SqliteStore.open(dir);

  expect(store.version).toBe(8);
  expect(store.getRun('stopped')).toMatchObject({
    status: 'done',
    ending: { result: 'stopped', node: 'a' },
    request: 'R1',
    repo: '/repo',
    worktrees: [WORKTREE],
    remarks: [],
    dry_run: null,
  });
  expect(store.getRun('done')).toMatchObject({ ending: { result: 'done', node: 'b' }, request: '', repo: '' });
  expect(store.getRun('waiting')).toMatchObject({ status: 'interrupted', waiting: null, ending: null });
  const view = { stages, limits: [], summary: null, workspace: null };
  expect(store.lastCheckpoint('waiting')).toMatchObject({ data: null, view });
  expect(store.lastCheckpoint('waiting')?.view).not.toHaveProperty('vars');
  expect(store.lastCheckpoint('done')?.view).toBeNull();
  expect([store.getProgress('waiting', 'a', 'ask:1'), store.getProgress('waiting', 'a', 'agent:x')]).toEqual([
    undefined,
    {},
  ]);
  expect(store.journal('stopped')).toEqual([]);
  store.appendJournal('stopped', [{ node: null, body: { kind: 'remark', text: 'after' } }]);
  expect(store.journal('stopped')).toHaveLength(1);

  // a run of an older musher has no data: listed, never resumed
  const { executor } = await fakeToy({ f: { start: 'a', nodes: { a: passing('done', 'end') } } });
  await expect(executor('f', { store }).resume('waiting')).rejects.toThrow(
    new FlowError('прогон waiting начат старым musher: начни новый прогон'),
  );
  expect(store.getRun('waiting')?.status).toBe('interrupted');
  store.close();
});

test('the lease: one owner at a time across connections; a dead one is taken over; beat and release only by its token', () => {
  const dir = tempDir('musher-sql-');
  const a = SqliteStore.open(dir);
  const b = SqliteStore.open(dir); // another process, as far as SQLite can tell
  a.createRun({ ...record('r1'), scenario: '/s/musher.yaml' }, bytes(''), at('a'), VIEW);
  const owner = (token: string): Owner => ({ pid: 1, host: 'h', token, seen: '2026-01-01T00:00:00Z' });

  expect(a.claim('r1', owner('A'), () => true)).toBeNull();
  expect(b.claim('r1', owner('B'), () => true)).toEqual(owner('A')); // alive: refused, nothing changes
  expect(b.owner('r1')).toEqual(owner('A'));
  expect(b.beat('r1', 'B', '2026-01-02T00:00:00Z')).toBe(false);
  expect(a.beat('r1', 'A', '2026-01-02T00:00:00Z')).toBe(true);
  b.release('r1', 'B'); // not its lease: kept
  expect(b.owner('r1')?.seen).toBe('2026-01-02T00:00:00Z');

  expect(b.claim('r1', owner('B'), () => false)).toBeNull(); // dead: taken over
  expect(a.beat('r1', 'A', '2026-01-03T00:00:00Z')).toBe(false); // the old owner finds out
  expect(b.getRun('r1')?.scenario).toBe('/s/musher.yaml');
  b.release('r1', 'B');
  expect(a.owner('r1')).toBeNull();
  expect(() => a.claim('ghost', owner('A'), () => true)).toThrow(/no run ghost/);
  a.close();
  b.close();
});
