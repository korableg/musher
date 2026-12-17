/**
 * Cleaning the state by hand (`musher prune`): the store's `prune` on both stores, the engine's report (the removed
 * runs' attachments, VACUUM), the command's lines — and `musher status <run> --journal`, the other command that reads
 * the store alone.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { main, type Io } from '../src/cli/main.ts';
import { Engine } from '../src/engine/api.ts';
import { HEARTBEAT_MS, RunLost } from '../src/engine/lease.ts';
import { RunMaintenance } from '../src/engine/maintenance.ts';
import { MemoryStore } from '../src/engine/memory_store.ts';
import { Runners } from '../src/engine/runners.ts';
import { RUNS_FILE, SqliteStore } from '../src/engine/sqlite_store.ts';
import { type JournalBody, type Owner, type RunRecord, type Store } from '../src/engine/store.ts';
import { sandboxLocation, SbxRuntime } from '../src/runtime/sbx.ts';
import type { Position, StoredView } from '../src/scenario/visit.ts';
import { STORES, tempDir, toy, type Toy } from './toy.ts';

const DAY = 24 * 3_600_000;
const NOW = new Date('2026-06-15T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

const VIEW: StoredView = { stages: [], limits: [], summary: null, workspace: null };
const at = (node: string): Position => ({ flow: 'f', node, label: null, can_skip: false });
const bytes = (text: string) => new TextEncoder().encode(text);

function record(id: string, status: RunRecord['status']): RunRecord {
  return {
    id,
    key: `K-${id}`,
    flow: 'f',
    scenario: null,
    status,
    ending: null,
    error: null,
    waiting: null,
    skip: [],
    routes: [],
    dry_run: null,
    request: 'r',
    repo: '/repo',
    worktrees: [],
    remarks: [],
    created: '',
    updated: '',
  };
}

/** A run of three checkpoints, its journal and progress, last updated `days` ago; `done` ends it. */
function seed(store: Store, clock: { now: string }, id: string, days: number, done: boolean): void {
  clock.now = ago(days);
  store.createRun({ ...record(id, 'running'), created: clock.now }, bytes('0'), at('a'), VIEW, [
    { node: null, body: { kind: 'start', request: 'r', repo: '/repo', flow: 'f', key: null } },
  ]);
  store.commit(id, 'a', bytes('1'), at('b'), VIEW, {});
  const ending = { result: 'done' as const, node: 'b' };
  if (done) store.commit(id, 'b', bytes('2'), null, VIEW, { status: 'done', ending });
  else store.commit(id, 'b', bytes('2'), at('c'), VIEW, { status: 'failed', error: 'x' });
  store.setProgress(id, 'c', 'agent:x', { session: 's' });
}

function storeOf(kind: (typeof STORES)[number], clock: { now: string }): Store {
  const now = () => clock.now;
  return kind === 'memory' ? new MemoryStore(now) : new SqliteStore(join(tempDir('musher-prune-'), RUNS_FILE), now);
}

/** A process on this host, its heartbeat now. */
const owner = (token: string): Owner => ({ pid: process.pid, host: hostname(), token, seen: new Date().toISOString() });

describe.each(STORES)('prune on the %s store', (kind) => {
  test('done runs older than the cutoff removed with everything of theirs; the rest kept, cut to their last checkpoint', () => {
    const clock = { now: '' };
    const store = storeOf(kind, clock);
    seed(store, clock, 'old', 10, true);
    seed(store, clock, 'fresh', 1, true);
    seed(store, clock, 'stuck', 30, false); // unfinished: never removed, however old
    seed(store, clock, 'driven', 20, true);
    store.claim('driven', owner('live'), () => true);
    const cutoff = ago(7);
    const alive = (o: Owner) => o.token === 'live';

    const dry = store.prune(cutoff, { dryRun: true, alive });
    expect(dry).toEqual({
      runs: [{ id: 'old', key: 'K-old', ending: { result: 'done', node: 'b' }, updated: ago(10) }],
      checkpoints: 6, // fresh, stuck, driven: two older each
    });
    expect(store.listRuns().map((r) => r.id)).toEqual(['stuck', 'driven', 'old', 'fresh']);
    expect(store.lastCheckpoint('stuck')?.seq).toBe(2);

    expect(store.prune(cutoff, { dryRun: false, alive })).toEqual(dry);

    expect(store.listRuns().map((r) => r.id)).toEqual(['stuck', 'driven', 'fresh']);
    expect([store.getRun('old'), store.lastCheckpoint('old'), store.journal('old')]).toEqual([
      undefined,
      undefined,
      [],
    ]);
    expect(store.getProgress('old', 'c', 'agent:x')).toBeUndefined();
    expect(store.lastCheckpoint('stuck')).toMatchObject({ seq: 2, node: 'c' }); // a resume needs only the last
    expect(store.getProgress('stuck', 'c', 'agent:x')).toEqual({ session: 's' });
    expect(store.journal('stuck')).toHaveLength(1);
    if (store instanceof SqliteStore) expect(store.checkpoints('stuck').map((c) => c.seq)).toEqual([2]);
    clock.now = NOW.toISOString();
    store.commit('stuck', 'c', bytes('3'), null, VIEW, { status: 'done' });
    expect(store.lastCheckpoint('stuck')?.seq).toBe(3); // numbered on from the last, not by the count

    expect(store.prune(cutoff, { dryRun: false, alive })).toEqual({ runs: [], checkpoints: 1 });
    store.close();
  });
});

describe("the engine's prune and the command", () => {
  let dir: string;
  let state: string;

  beforeEach(() => {
    dir = tempDir('musher-prune-cli-');
    state = join(dir, 'state');
    process.env.MUSHER_STATE_DIR = state;
    process.env.API_TOKEN = 'sekrit-value-123';
    writeFileSync(join(dir, 'musher.yaml'), 'runtime: {sbx: {secrets: [API_TOKEN]}}\nprune: {older_than: 2d}\n');
  });

  afterEach(() => {
    delete process.env.API_TOKEN;
  });

  async function musher(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const [out, err] = [new PassThrough(), new PassThrough()];
    let [o, e] = ['', ''];
    out.on('data', (chunk: Buffer) => (o += chunk.toString()));
    err.on('data', (chunk: Buffer) => (e += chunk.toString()));
    const input = new PassThrough();
    input.end();
    const io: Io = { stdin: input, stdout: out, stderr: err, cwd: dir };
    const code = await main([...argv, '--config', dir], io);
    return { code, out: Bun.stripANSI(o), err: Bun.stripANSI(e) };
  }

  /** The state dir's store with runs done 10 days ago (`old`) and one unfinished. */
  function seeded(): void {
    const clock = { now: '' };
    const store = new SqliteStore(join(state, RUNS_FILE), () => clock.now);
    seed(store, clock, 'old', 10, true);
    seed(store, clock, 'open', 10, false);
    store.appendJournal('open', [{ node: 'b', body: { kind: 'remark', text: 'use sekrit-value-123 here' } }]);
    store.close();
  }

  test("prune --dry-run says what would go; prune removes it, the musher.yaml's age by default", async () => {
    seeded();
    const dry = await musher(['prune', '--dry-run']);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain('Будут удалены прогоны (1):');
    expect(dry.out).toMatch(/old +K-old +готово +\d+ д \d+ ч/);
    expect(dry.out).toContain('Будут срезаны старые контрольные точки: 2');
    expect(dry.out).toContain('(dry run: ничего не изменено)');

    const none = await musher(['prune', '--older-than', '3000d', '--dry-run']);
    expect(none.out).toContain('Законченных прогонов старше срока нет.');

    const real = await musher(['prune']);
    expect(real.code).toBe(0);
    expect(real.out).toContain('Удалены прогоны (1):');
    expect(real.out).toContain('Срезаны старые контрольные точки: 2');
    expect(real.out).toMatch(/База: \d+ КБ → \d+ КБ/);
    const status = await musher(['status', '--json']);
    expect((JSON.parse(status.out) as { id: string }[]).map((r) => r.id)).toEqual(['open']);
    expect((await musher(['prune', '--older-than', 'soon'])).err).toContain('--older-than: "soon" is not a duration');
  });

  const runIds = async () =>
    (JSON.parse((await musher(['status', '--json'])).out) as { id: string }[]).map((r) => r.id).sort();

  test('prune --all: every run, unfinished too, as discard takes it — after one question; --dry-run only says', async () => {
    seeded();
    const dry = await musher(['prune', '--all', '--dry-run']);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain('Будут удалены все прогоны (2), законченные и нет:');
    expect(dry.out).toMatch(/ open +K-open +упал/);
    expect(dry.out).toContain('(dry run: ничего не изменено)');
    expect(await runIds()).toEqual(['old', 'open']);

    expect(await musher(['prune', '--all', '--older-than', '1d'])).toMatchObject({
      code: 1,
      err: expect.stringContaining('--all удаляет прогоны любого возраста'),
    });

    const declined = await musher(['prune', '--all']); // stdin closed: no answer is a no
    expect(declined.code).toBe(1);
    expect(declined.out).toContain('Удалить прогоны (2) вместе с их worktree и ветками (коммиты пропадут)? [y/N]');
    expect(await runIds()).toEqual(['old', 'open']);

    const real = await musher(['prune', '--all', '-y']);
    expect(real.code).toBe(0);
    expect(real.out).toContain('Прогон old удалён.');
    expect(real.out).toContain('Прогон open удалён.');
    expect(real.out).toMatch(/База: \d+ КБ → \d+ КБ/);
    expect(await runIds()).toEqual([]);
    expect((await musher(['prune', '--all', '-y'])).out).toContain('Прогонов нет.');
  });

  test('prune --all leaves a run another live process drives, and says so', async () => {
    seeded();
    const store = new SqliteStore(join(state, RUNS_FILE));
    store.claim('open', owner('live'), () => true);
    store.addAlias('open', 'old'); // an alias of the old run must never hide the busy id
    store.close();
    const out = await musher(['prune', '--all', '-y']);
    expect(out.code).toBe(0);
    expect(out.out).toContain('Удаляются все прогоны (1), законченные и нет:');
    expect(out.out).toContain('Остаются — их ведёт другой процесс:');
    expect(out.out).toContain(`open (pid ${process.pid})`);
    expect(await runIds()).toEqual(['open']);
  });

  test('status <run> --journal: the text the supervisor would read, or its entries as JSON — secrets masked', async () => {
    seeded();
    const text = await musher(['status', 'open', '--journal']);
    expect(text.code).toBe(0);
    expect(text.out).toContain('Request: r\nKey: K-open');
    expect(text.out).toContain('- use ••• here');
    expect(text.out).not.toContain('sekrit-value-123');

    const json = await musher(['status', 'open', '--journal', '--json']);
    const entries = JSON.parse(json.out) as { node: string | null; body: { kind: string; text?: string } }[];
    expect(entries.map((e) => e.body.kind)).toEqual(['start', 'remark']);
    expect(entries[1]?.body.text).toBe('use ••• here');

    expect(await musher(['status', '--journal'])).toMatchObject({
      code: 1,
      err: expect.stringContaining('только для прогона'),
    });
    expect(await musher(['status', 'nope', '--journal'])).toMatchObject({ code: 1, err: 'Прогона nope нет.\n' });
  });

  test('status exports journal entries to CSV and Markdown by key', async () => {
    seeded();
    const store = new SqliteStore(join(state, RUNS_FILE), () => ago(10));
    store.addAlias('K-open', 'open');
    store.appendJournal('open', [
      {
        node: 'проверка',
        body: {
          kind: 'command',
          command: 'echo "a,b"',
          exit_code: 3,
          output: 'первая строка\n````\nсекрет: sekrit-value-123',
          canned: false,
        },
      },
      { node: ' =1+1', body: { kind: 'legacy', note: 'старое событие' } as unknown as JournalBody },
    ]);
    store.close();

    const csv = await musher(['status', 'K-open', '--journal', '--format', 'csv']);
    expect(csv).toMatchObject({ code: 0, err: '' });
    const [header, start, remark, command, legacy, last] = csv.out.split('\r\n');
    expect(header).toBe('seq,timestamp,node,kind,summary,body_json');
    expect(start).toContain(',,start,run started (flow f),');
    expect(remark).toContain('use ••• here');
    expect(command).toContain(',проверка,command,"[проверка] $ echo ""a,b"" → exit 3 — секрет: •••",');
    expect(command).toContain('первая строка\\n````\\nсекрет: •••');
    expect(legacy).toContain(",' =1+1,legacy,");
    expect(legacy).toContain('""note"":""старое событие""');
    expect(last).toBe('');
    expect(csv.out).not.toContain('sekrit-value-123');

    const md = await musher(['status', 'K-open', '--journal', '--format', 'md']);
    expect(md).toMatchObject({ code: 0, err: '' });
    expect(md.out).toContain('# Журнал исполнения\n\n**Прогон** K\\-open · **Записей** 4');
    expect(md.out).toContain('## Шаг проверка');
    expect(md.out).toContain('`````text\nпервая строка\n````\nсекрет: •••\n`````');
    expect(md.out).not.toContain('sekrit-value-123');
  });

  test('status journal exports an empty history and checks the requested format', async () => {
    const store = new SqliteStore(join(state, RUNS_FILE));
    store.createRun(record('empty', 'done'), bytes('0'), at('a'), VIEW);
    store.close();

    expect(await musher(['status', 'empty', '--journal', '--format', 'csv'])).toEqual({
      code: 0,
      out: 'seq,timestamp,node,kind,summary,body_json\r\n',
      err: '',
    });
    expect((await musher(['status', 'empty', '--journal', '--format', 'md'])).out).toContain('Журнал пуст.');
    expect(await musher(['status', 'empty', '--format', 'csv'])).toMatchObject({
      code: 1,
      out: '',
      err: '--format применяется только с --journal.\n',
    });
    for (const flags of [
      ['--format', 'csv', '--json'],
      ['--format', 'xml'],
    ]) {
      expect(await musher(['status', 'empty', '--journal', ...flags])).toMatchObject({ code: 1, out: '' });
    }
    expect(await musher(['status', 'nope', '--journal', '--format', 'csv'])).toMatchObject({
      code: 1,
      out: '',
      err: 'Прогона nope нет.\n',
    });
  });

  test("the engine drops the removed runs' attachments; VACUUM waits while another live process drives a run", async () => {
    const t = toy();
    const clock = { now: '' };
    const store = new SqliteStore(join(t.settings.stateDir, RUNS_FILE), () => clock.now);
    seed(store, clock, 'old', 10, true);
    seed(store, clock, 'open', 10, false);
    const files = (run: string) => join(t.settings.stateDir, 'attachments', run);
    mkdirSync(files('old'), { recursive: true });
    mkdirSync(files('open'), { recursive: true });
    const engine = await Engine.open({ settings: t.settings, store });

    store.claim('open', { ...owner('another'), pid: process.pid }, () => false);
    const report = await engine.prune(7 * DAY, { now: NOW });
    expect(report).toMatchObject({ runs: [{ id: 'old' }], checkpoints: 2 });
    expect(report.vacuum).toBe(`прогон open ведёт другой процесс (pid ${process.pid})`);
    expect(report.before).toBeGreaterThan(0);
    expect([existsSync(files('old')), existsSync(files('open'))]).toEqual([false, true]);

    store.release('open', 'another');
    expect(await engine.prune(7 * DAY, { now: NOW })).toMatchObject({ runs: [], checkpoints: 0, vacuum: null });
    await engine.close();
  });
});

async function sandboxFor(t: Toy, id: string) {
  const run = { id, stateDir: t.settings.stateDir, repo: t.dir };
  const location = sandboxLocation(run);
  const binary = join(t.dir, `fake-sbx-${id}`);
  const fail = `${binary}.fail`;
  const log = `${binary}.log`;
  writeFileSync(
    binary,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\ncase "$1" in\nls) echo '${location.name}' ;;\nrm) if [ -e '${fail}' ]; then echo busy; exit 1; fi ;;\nesac\n`,
  );
  chmodSync(binary, 0o755);
  const config = { ...t.settings.config.runtime.sbx, binary, template: 'test-template' };
  await new SbxRuntime(config, { run }, async () => ({ code: 0, out: '' })).prepare({
    spec: {
      name: 'reader',
      description: '',
      prompt: '',
      provider: 'anthropic',
      model: 'm',
      tools: [],
      effort: null,
      timeout: null,
      sandbox: 'read',
    },
    prompt: '',
    cwd: t.dir,
    label: 'reader',
    resume: null,
    node: null,
    output: null,
    signal: new AbortController().signal,
    instructions: '',
    launch: null,
  });
  return { location, binary, fail, log };
}

test.each(STORES)(
  'engine prune removes VM before state on %s; dry-run and active runs cause no VM mutation',
  async (kind) => {
    const t = toy();
    const clock = { now: '' };
    const store = storeOf(kind, clock);
    seed(store, clock, 'old', 10, true);
    seed(store, clock, 'active', 10, true);
    store.claim('active', owner('live'), () => false);
    const old = await sandboxFor(t, 'old');
    const active = await sandboxFor(t, 'active');
    const attachments = join(t.settings.stateDir, 'attachments', 'old');
    mkdirSync(attachments, { recursive: true });
    const engine = await Engine.open({ settings: t.settings, store });
    expect((await engine.prune(7 * DAY, { now: NOW, dryRun: true })).runs.map((run) => run.id)).toEqual(['old']);
    expect(existsSync(old.log)).toBe(false);
    expect(existsSync(old.location.manifest)).toBe(true);
    writeFileSync(old.fail, 'fail');
    await expect(engine.prune(7 * DAY, { now: NOW })).rejects.toThrow('sbx remove failed');
    expect(store.getRun('old')).toBeDefined();
    expect(existsSync(attachments)).toBe(true);
    expect(existsSync(old.location.manifest)).toBe(true);
    expect(store.owner('old')).toBeNull();
    rmSync(old.fail);
    expect((await engine.prune(7 * DAY, { now: NOW })).runs.map((run) => run.id)).toEqual(['old']);
    expect(store.getRun('old')).toBeUndefined();
    expect(existsSync(attachments)).toBe(false);
    expect(existsSync(old.location.manifest)).toBe(false);
    expect(readFileSync(old.log, 'utf8')).toContain(`rm --force ${old.location.name}`);
    expect(store.getRun('active')).toBeDefined();
    expect(existsSync(active.log)).toBe(false);
    expect(existsSync(active.location.manifest)).toBe(true);
    await engine.close();
  },
);

test.each([true, false])(
  'prune releases every lease when the first release fails (sandbox failure: %s)',
  async (failRemoval) => {
    const clock = { now: '' };
    const store = new MemoryStore(() => clock.now);
    seed(store, clock, 'first', 10, true);
    seed(store, clock, 'second', 9, true);
    const released: string[] = [];
    const release = store.release.bind(store);
    const busy = new Error('SQLITE_BUSY');
    store.release = (id, token) => {
      released.push(id);
      if (id === 'first') throw busy;
      release(id, token);
    };
    const removal = new Error('sbx remove failed');
    const remove = async () => {
      if (failRemoval) throw removal;
    };
    const maintenance = new RunMaintenance(store, { remove }, { drop: () => undefined });
    await expect(maintenance.prune(7 * DAY, { now: NOW })).rejects.toBe(failRemoval ? removal : busy);
    expect(released).toEqual(['first', 'second']);
    expect(store.owner('second')).toBeNull();
    if (failRemoval) expect(store.getRun('second')).toBeDefined();
  },
);

test('prune starts no heartbeat if the transaction claiming the run rolls back at commit', async () => {
  class FailingCommitStore extends MemoryStore {
    override transaction<T>(write: () => T): T {
      return super.transaction(() => {
        const result = write();
        if (this.owner('old')) throw new Error('commit failed');
        return result;
      });
    }
  }
  const clock = { now: '' };
  const store = new FailingCommitStore(() => clock.now);
  seed(store, clock, 'old', 10, true);
  const maintenance = new RunMaintenance(store, { remove: async () => undefined }, { drop: () => undefined });
  const timers: NodeJS.Timeout[] = [];
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    const timer = realInterval(fn, ms);
    if (ms === HEARTBEAT_MS) timers.push(timer);
    return timer;
  }) as typeof setInterval;
  try {
    await expect(maintenance.prune(7 * DAY, { now: NOW })).rejects.toThrow('commit failed');
    expect(store.owner('old')).toBeNull();
    expect(timers).toHaveLength(0);
  } finally {
    globalThis.setInterval = realInterval;
    for (const timer of timers) clearInterval(timer);
  }
});

test.each(STORES)('%s: prune checks every token after sandbox removal before deleting any rows', async (kind) => {
  const t = toy();
  const clock = { now: '' };
  const store = storeOf(kind, clock);
  seed(store, clock, 'first', 10, true);
  seed(store, clock, 'second', 9, true);
  const engine = await Engine.open({ settings: t.settings, store });
  const remove = spyOn(Runners.prototype, 'remove').mockImplementation(async (id) => {
    if (id === 'second') store.claim('first', owner('takeover'), () => false);
  });
  try {
    await expect(engine.prune(7 * DAY, { now: NOW })).rejects.toThrow(RunLost);
    expect(store.getRun('first')).toBeDefined();
    expect(store.getRun('second')).toBeDefined();
    expect(store.owner('first')?.token).toBe('takeover');
    expect(store.owner('second')).toBeNull();
  } finally {
    remove.mockRestore();
    await engine.close();
  }
});

test('prune cannot delete a newly eligible run that appeared after its candidate snapshot', async () => {
  const t = toy();
  const clock = { now: '' };
  class RacingStore extends MemoryStore {
    override claim(id: string, lease: Owner, alive: (current: Owner) => boolean) {
      if (id === 'old' && !this.getRun('late')) seed(this, clock, 'late', 20, true);
      return super.claim(id, lease, alive);
    }
  }
  const store = new RacingStore(() => clock.now);
  seed(store, clock, 'old', 10, true);
  const late = await sandboxFor(t, 'late');
  const engine = await Engine.open({ settings: t.settings, store });
  expect((await engine.prune(7 * DAY, { now: NOW })).runs.map((run) => run.id)).toEqual(['old']);
  expect(store.getRun('late')).toBeDefined();
  expect(existsSync(late.log)).toBe(false);
  expect(existsSync(late.location.manifest)).toBe(true);
  await engine.close();
});
