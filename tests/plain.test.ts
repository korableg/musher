/**
 * `musher` without a terminal (`PlainView`): the log as lines, the forms answered by lines of stdin — through `main`
 * with its streams in memory, on a scenario without agents (no Docker; a dry run only where its marks are tested).
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { beforeEach, describe, expect, test } from 'bun:test';
import { main, type Io } from '../src/cli/main.ts';
import { SqliteStore } from '../src/engine/sqlite_store.ts';
import { canListen, warnIfNoSockets } from './sockets.ts';
import { tempDir } from './toy.ts';

/** A form of one multiline field, then a gate showing what was typed. musher.yaml has no `agents:` at all. */
const SCENARIO = join(import.meta.dirname, 'fixtures', 'note_scenario.ts');

let dir: string;
let state: string;

beforeEach(() => {
  dir = tempDir('musher-plain-');
  // the scenario's socket is `<state>/run/scenario-<pid>-<n>.sock`, at most 103 bytes: under macOS's long $TMPDIR
  // `<dir>/state` is too deep for it (musher refuses the start), so the state dir is a short one of its own
  state = tempDir('mp-');
  process.env.MUSHER_STATE_DIR = state;
  writeFileSync(join(dir, 'musher.yaml'), `scenario: {command: [bun, ${JSON.stringify(SCENARIO)}]}\n`);
});

interface Ran {
  code: number;
  out: string;
  err: string;
}

/** `musher <argv> --config <scenario>` with these lines on stdin (null: a stdin that never ends); `stdout` replaces the recorded one. */
async function musher(argv: string[], stdin: string[] | null = [], stdout?: Writable): Promise<Ran> {
  const input = new PassThrough();
  const out = new PassThrough();
  const err = new PassThrough();
  let [o, e] = ['', ''];
  out.on('data', (chunk: Buffer) => (o += chunk.toString()));
  err.on('data', (chunk: Buffer) => (e += chunk.toString()));
  if (stdin !== null) input.end(stdin.map((line) => `${line}\n`).join(''));
  const io: Io = { stdin: input, stdout: stdout ?? out, stderr: err, cwd: dir };
  const code = await main([...argv, '--config', dir], io);
  return { code, out: Bun.stripANSI(o), err: Bun.stripANSI(e) };
}

/** The runs as the store has them: id → status, the note typed. */
function runs(): { id: string; status: string; note: unknown }[] {
  const store = SqliteStore.open(state);
  try {
    const noteOf = (data: Uint8Array | null | undefined) =>
      data ? (JSON.parse(new TextDecoder().decode(data)) as { note?: unknown }).note : undefined;
    return store
      .listRuns()
      .map((r) => ({ id: r.id, status: r.status, note: noteOf(store.lastCheckpoint(r.id)?.data) }));
  } finally {
    store.close();
  }
}

warnIfNoSockets('plain.test.ts (the scenario process serves on a unix socket)');

describe.skipIf(!canListen)('plain mode', () => {
  test('a form answered line by line: a multiline field to its «.», Enter at the gate', async () => {
    const ran = await musher(['run', 'x'], ['первая строка', 'вторая', '.', '']);

    expect(ran.code).toBe(0);
    expect(ran.out).toContain('Текст (строка «.» — конец)');
    expect(ran.out).toMatch(/│ первая строка +│/);
    expect(ran.out).toContain('где     готово');
    expect(runs()).toEqual([{ id: expect.any(String), status: 'done', note: 'первая строка\nвторая' }]);
  });

  test('the end of input at a multiline field leaves the run waiting, at once', async () => {
    const started = performance.now();
    const ran = await musher(['run', 'x']);
    const blank = await musher(['run', 'x'], ['   ']); // a blank answer is asked again, then the input ends

    expect([ran.code, blank.code]).toEqual([0, 0]);
    expect(ran.out).toMatch(/Ждёт ответа: musher resume run-/);
    expect(blank.out).toContain('Пусто — введи текст.');
    expect(blank.out.match(/Пусто/g)).toHaveLength(1);
    expect(runs().map((r) => r.status)).toEqual(['waiting', 'waiting']);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  test('a dry run: said at its start, its hint carries --dry-run; resumed without it, refused and left as it was', async () => {
    const ran = await musher(['run', '--dry-run', 'x']);

    expect(ran.code).toBe(0);
    expect(ran.out).toContain('dry-run: агенты отвечают заготовками из musher.dry-run.yaml');
    expect(ran.out).toMatch(/Ждёт ответа: musher resume --dry-run run-/);
    const id = String(runs()[0]?.id);
    const live = await musher(['resume', id], ['текст', '.', '']);
    expect([live.code, live.err]).toEqual([2, expect.stringContaining(`прогон ${id} начат с --dry-run`)]);
    expect(runs()).toEqual([{ id, status: 'waiting', note: '' }]);

    // a resume that only shows the form again has no run_started: the dry run is said when the invocation opens, once
    const again = await musher(['resume', '--dry-run', id]);
    expect(again.code).toBe(0);
    expect(again.out.match(/dry-run: агенты отвечают заготовками/g)).toHaveLength(1);
    expect(again.out).toMatch(/Ждёт ответа: musher resume --dry-run run-/);
  });

  test('resume without a run: the choice and the form after it read one stdin', async () => {
    await musher(['run', 'x']);
    await musher(['run', 'x']);
    const [older, newer] = runs();

    const ran = await musher(['resume'], ['2', 'из второго', '.', '']); // #2: the older one (the latest is first)

    expect(ran.code).toBe(0);
    expect(ran.out).toContain('Какой продолжить [1]');
    expect(ran.out).toMatch(/│ из второго +│/);
    expect(runs()).toEqual([
      { id: String(older?.id), status: 'done', note: 'из второго' },
      { id: String(newer?.id), status: 'waiting', note: '' },
    ]);
    await musher(['run', 'x']);
    expect((await musher(['resume'])).err).toContain('Прогон не выбран.'); // the end of input picks nothing
  });

  test("stdout's reader gone (EPIPE) stops the run quietly, even at a form on a stdin that never ends", async () => {
    const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    /** A stdout whose reader goes away after `after` writes (`musher run … | head`). */
    const closing = (after: number) => {
      let writes = 0;
      return new Writable({
        write(_chunk, _encoding, done) {
          writes += 1;
          done(writes > after ? epipe() : null);
        },
      });
    };
    /** A stdout whose reader goes away at the first line `at` matches: every write from it fails. */
    const goneAt = (at: RegExp) => {
      let gone = false;
      return new Writable({
        write(chunk: Buffer, _encoding, done) {
          gone ||= at.test(chunk.toString());
          done(gone ? epipe() : null);
        },
      });
    };

    const plain = await musher(['run', 'x'], null, closing(2));
    const jsonl = await musher(['run', '--jsonl', 'x'], null, goneAt(/"kind":"waiting"/)); // gone as the form comes
    const answered = await musher(['run', 'x'], ['текст', '.', ''], closing(14)); // the reader gone at the summary: both forms answered before

    expect([plain.code, jsonl.code, answered.code]).toEqual([0, 0, 0]);
    expect(runs().map((r) => r.status)).toEqual(['waiting', 'waiting', 'done']);

    // gone at once, before the run reaches its form: stopped where it is — interrupted (130), or already waiting (0)
    const started = performance.now();
    const early = await musher(['run', '--jsonl', 'x'], null, closing(0));
    const status = runs().at(-1)?.status;
    expect([early.code, status]).toEqual(status === 'waiting' ? [0, 'waiting'] : [130, 'interrupted']);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
