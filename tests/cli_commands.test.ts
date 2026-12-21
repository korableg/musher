/**
 * `musher …` against the example scenario (examples/hello: a process speaking the scenario protocol) on dry-run:
 * through `main` with its streams in memory, and through bin/musher.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { paint, setColors } from '../src/cli/ansi.ts';
import { flowsLines, nodesLines, pruneAllLines, runsTable, summary } from '../src/cli/commands.ts';
import { main, type Io } from '../src/cli/main.ts';
import { loadSettings } from '../src/config/settings.ts';
import type { ErrorReport } from '../src/engine/error_history.ts';
import type { RunDetail, RunInfo } from '../src/engine/runs.ts';
import { SqliteStore } from '../src/engine/sqlite_store.ts';
import type { RunStatus } from '../src/engine/store.ts';
import { MAX_SOCKET_PATH } from '../src/scenario/client.ts';
import { agentCall, fakeFlow, FakeScenario, fakeScenario, type Work } from './fake_scenario.ts';
import { END, retry } from './routes.ts';
import { canListen, warnIfNoSockets } from './sockets.ts';
import { png, tempDir } from './toy.ts';

const ROOT = resolve(import.meta.dirname, '..');
const HELLO = join(ROOT, 'examples', 'hello');
const CONFIG = join(HELLO, 'musher.yaml');

const REDO = { choice: 'redo', comment: 'короче' };
const APPROVE = { choice: 'approve' };

interface Ran {
  code: number;
  out: string;
  err: string;
}

/** `musher <argv>` with these lines on stdin. */
async function musher(argv: string[], stdin: string[] = []): Promise<Ran> {
  const input = new PassThrough();
  const out = new PassThrough();
  const err = new PassThrough();
  let stdout = '';
  let stderr = '';
  out.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  err.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  input.end(stdin.map((line) => `${line}\n`).join(''));
  const io: Io = { stdin: input, stdout: out, stderr: err, cwd: HELLO };
  const code = await main(argv, io);
  return { code, out: stdout, err: stderr };
}

function events(out: string): { kind: string; [k: string]: unknown }[] {
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string });
}

const json = (answers: object[]) => answers.map((a) => JSON.stringify(a));
const strip = (text: string) => Bun.stripANSI(text);

/** A run as `status` lists it: waiting at `a`, of `scenario`, a dry run or not (null: of an older musher, unknown). */
function info(id: string, scenario: string | null, dryRun: boolean | null = null): RunInfo {
  return {
    id,
    key: null,
    flow: 'f',
    scenario,
    dry_run: dryRun,
    request: 'x',
    node: 'a',
    status: 'waiting',
    ending: null,
    error: null,
    created: '',
    updated: '',
  };
}

/** A test that starts hello's process: it serves on a unix socket, which a sandbox may not allow. */
const helloTest = test.skipIf(!canListen);
warnIfNoSockets('cli_commands.test.ts, the tests that start examples/hello');

/** A copy of hello elsewhere, its packages reachable. */
function copyHello(prefix: string): string {
  const dir = tempDir(prefix);
  cpSync(HELLO, dir, { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
}

beforeEach(() => {
  process.env.MUSHER_STATE_DIR = tempDir('musher-cli-');
});

afterEach(() => {
  delete process.env.MUSHER_CONFIG;
});

describe('musher run --jsonl', () => {
  helloTest(
    "events out, answers in, to the end; an answer that doesn't fit is refused and the next line read",
    async () => {
      const ran = await musher(
        ['run', '--dry-run', '--config', CONFIG, '--jsonl', 'x'],
        [...json([{ choice: 'nope' }]), 'not json', ...json([REDO, APPROVE])],
      );

      const all = events(ran.out);
      expect(ran.code).toBe(0);
      expect(
        all.filter((e) => e.kind === 'waiting').map((e) => (e.form as { blocks: { text: string }[] }).blocks[0]?.text),
      ).toEqual(['Первая версия заметки.', 'Заметка, короче.']);
      expect(all.filter((e) => e.kind === 'answer_refused').map((e) => String(e.error))).toEqual([
        expect.stringContaining('no choice "nope"'),
        expect.stringContaining('not JSON'),
      ]);
      expect(all.at(-1)).toMatchObject({ kind: 'done', ending: 'done', node: 'approve' });
    },
  );

  helloTest(
    "run --attach: the task's file reaches its agent; a path in an answer is attached too; the paths stay out of the events",
    async () => {
      const dir = tempDir('musher-attach-');
      writeFileSync(join(dir, 'shot.png'), png(4, 4));
      writeFileSync(join(dir, 'trace.log'), 'boom');
      const redo = { choice: 'redo', comment: `see [attachment:${join(dir, 'trace.log')}]` };
      const ran = await musher(
        ['run', '--dry-run', '--config', CONFIG, '--jsonl', '--attach', join(dir, 'shot.png'), 'x'],
        json([redo, APPROVE]),
      );

      const all = events(ran.out);
      expect(ran.code).toBe(0);
      expect(all.filter((e) => e.kind === 'agent_prompt').map((e) => String(e.prompt).split('\n')[2])).toEqual([
        expect.stringMatching(/^x \[attachment:att-[0-9a-f]{8}\]$/), // the token: the agent gets the image
        expect.stringMatching(/^x \[attachment:att-[0-9a-f]{8}\]$/),
      ]);
      expect(
        all.filter((e) => e.kind === 'agent_text' && String(e.text).includes('вложения')).map((e) => e.text),
      ).toEqual([
        '[dry-run] writer получил вложения: shot.png (картинка)',
        '[dry-run] writer получил вложения: shot.png (картинка), trace.log (файл)',
      ]);
      expect(ran.out).not.toContain(dir);

      const missing = await musher([
        'run',
        '--dry-run',
        '--config',
        CONFIG,
        '--jsonl',
        '--attach',
        join(dir, 'nope.png'),
        'x',
      ]);
      expect([missing.code, missing.err]).toEqual([
        2,
        expect.stringContaining(`вложение: нет файла ${join(dir, 'nope.png')}`),
      ]);
    },
  );

  helloTest(
    'a line that is JSON but no answer (42, null, an array, a field of the wrong type) is refused, not the end',
    async () => {
      const ran = await musher(
        ['run', '--dry-run', '--config', CONFIG, '--jsonl', 'x'],
        ['42', 'null', '[1]', '{"choice": 5}', ...json([APPROVE])],
      );

      expect(ran.code).toBe(0);
      const refused = events(ran.out).filter((e) => e.kind === 'answer_refused');
      expect(refused.map((e) => String(e.error).split(':')[0])).toEqual([
        'not an answer',
        'not an answer',
        'not an answer',
        'not an answer',
      ]);
      expect(events(ran.out).at(-1)).toMatchObject({ kind: 'done', ending: 'done' });
    },
  );

  helloTest('the end of input leaves the run waiting; resume goes on', async () => {
    const first = await musher(['run', '--dry-run', '--config', CONFIG, '--jsonl', 'x']);
    expect(first.code).toBe(0);
    const waiting = events(first.out).at(-1);
    expect(waiting).toMatchObject({ kind: 'waiting', form: { node: 'approve' } });

    const again = await musher(['resume', String(waiting?.run), '--dry-run', '--config', CONFIG, '--jsonl']); // no answer: the form again
    expect(events(again.out).map((e) => e.kind)).toEqual(['waiting']);
    const id = String(waiting?.run);
    const live = await musher(['resume', id, '--config', CONFIG, '--jsonl'], json([APPROVE])); // a dry run: not live
    expect(live.code).toBe(2);
    expect(strip(live.err)).toContain(`прогон ${id} начат с --dry-run: musher resume --dry-run ${id}`);
    expect(events(live.out).filter((e) => e.kind === 'run_started')).toEqual([]); // refused before anything ran

    const rest = await musher(['resume', '--dry-run', '--config', CONFIG, '--jsonl'], json([APPROVE])); // the only unfinished run
    expect(events(rest.out).at(-1)).toMatchObject({ kind: 'done', ending: 'done' });
    expect((await musher(['resume', '--config', CONFIG])).err).toContain('Незавершённых прогонов нет');
  });
});

describe('musher run without a terminal', () => {
  helloTest('the log as lines, the forms answered line by line', async () => {
    // redo with a remark, then Enter: approve
    const ran = await musher(['run', '--dry-run', '--config', CONFIG, 'x'], ['r', 'короче', '']);

    const out = strip(ran.out);
    expect(ran.code).toBe(0);
    expect(out).toContain('╭─ Заметка готова ─'); // the form's title on its first block's frame: no rule of its own
    expect(out).not.toContain('── Заметка готова ──');
    expect(out.match(/── approve ─/g)).toHaveLength(2); // a rule per visit: started again after an answer, none
    expect(out).toContain('Enter, a — принять · r — переписать · b — прервать · текст — переписать');
    expect(out).toMatch(/✓ approve {2}\d+s · redo → write/);
    expect(out).toContain('── итог ──');
    expect(out).toContain('где     готово');
  });
});

describe('musher errors', () => {
  test('latest runs, alias, recovery, masked JSON and independent scenario outcomes', async () => {
    const store = new SqliteStore(join(process.env.MUSHER_STATE_DIR!, 'runs.sqlite'), () => '2026-03-02');
    const failed = { kind: 'failed', error: 'failure --password=private-value' } as const;
    for (const id of ['older', 'latest']) {
      store.createRun(
        {
          id,
          flow: 'f',
          scenario: CONFIG,
          ending: null,
          dry_run: false,
          request: 'x',
          created: '2026-03-01',
          key: 'K-' + id,
          status: 'failed',
          error: failed.error,
          waiting: null,
          routes: [],
          skip: [],
          remarks: [],
          repo: HELLO,
          worktrees: [],
          updated: '2026-03-01',
        },
        new Uint8Array(),
        { flow: 'f', node: 'a', label: null, can_skip: true },
        { stages: [], limits: [], summary: null, workspace: null },
        [{ node: 'a', body: failed }],
      );
    }
    store.updateRun('latest', { status: 'done', error: null }, [
      { node: 'a', body: { kind: 'resumed', from: 'failed' } },
      { node: 'a', body: { kind: 'command', command: 'probe', exit_code: 1, output: 'private-value', canned: false } },
      {
        node: 'a',
        body: { kind: 'checkpoint', outcome: 'blocked', skipped: false, status: 'done', next: null, key: null },
      },
    ]);
    store.close();
    const read = (...argv: string[]) => musher([...argv, '--config', CONFIG]);
    const one = await read('errors', '--limit', '1', '--outcomes', '--json');
    expect(one.code).toBe(0);
    expect(one.out).not.toContain('private-value');
    const reports = JSON.parse(one.out) as ErrorReport[];
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      id: 'latest',
      errors: [{ category: 'unknown', state: 'recovered', attempts: [{ resumed_at: expect.any(String) }] }],
      outcomes: [{ outcome: 'blocked' }],
    });
    const filtered = await read('errors', '--unresolved');
    expect(filtered.out).toContain('older');
    expect(filtered.out).not.toContain('latest');
    expect(filtered.out).not.toContain('private-value');
    expect((await read('status', 'K-latest')).out).toContain('шаг завершён');
    const detail = JSON.parse((await read('status', 'latest', '--json')).out) as RunDetail;
    expect(detail.errors).toEqual(reports[0]?.errors);
    for (const args of [[], ['K-older']]) {
      const shown = await read('status', ...args, '--json');
      expect(shown.code).toBe(0);
      expect(shown.out).toContain('failure');
      expect(shown.out).not.toContain('private-value');
    }
    for (const format of [[], ['--json']]) {
      for (const command of ['status', 'errors']) {
        const missing = await read(command, 'missing', ...format);
        expect(missing.code).toBe(1);
        expect(missing.err).toContain('missing');
      }
    }
    for (const [command, ...args] of [
      ['status'],
      ['status', '--json'],
      ['status', '--journal'],
      ['status', '--journal', '--format', 'csv'],
      ['errors', '--json'],
      ['discard'],
      ['resume'],
    ] as const) {
      expect(await read(command, 'TOKEN=private-value', ...args)).toMatchObject({
        code: 1,
        err: 'Прогона TOKEN=••• нет.\n',
      });
    }
    expect((await read('errors', '--limit', '0')).code).toBe(1);
  });
});

describe('status, discard and the rest', () => {
  helloTest('status lists runs and shows one; discard asks, then removes the run', async () => {
    const ran = await musher(['run', '--dry-run', '--config', CONFIG, '--jsonl', 'x'], json([APPROVE]));
    const run = String(events(ran.out)[0]?.run);
    const listed = strip((await musher(['status', '--config', CONFIG])).out);
    expect(listed.split('\n')[1]).toMatch(new RegExp(`^1 {2}${run} {2}— {5}готово · dry-run`));
    expect(listed).not.toContain('Продолжить:'); // nothing unfinished to go on with
    const shown = strip((await musher(['status', run, '--config', CONFIG])).out);
    expect(shown).toContain(`прогон    ${run}`); // one block with сценарий: the widest name
    expect(shown).toContain('  режим     dry-run');

    expect((await musher(['discard', run, '--config', CONFIG], ['n'])).code).toBe(1);
    expect((await musher(['discard', run, '--config', CONFIG], ['y'])).code).toBe(0);
    expect((await musher(['status', run, '--config', CONFIG])).err).toContain(`Прогона ${run} нет.`);
  });

  helloTest('flows, nodes; a broken config says why', async () => {
    const flows = strip((await musher(['flows', '--config', CONFIG])).out);
    expect(flows).toContain('approve: approve → end · redo → write · abort → end (stopped)');
    const nodes = strip((await musher(['nodes', '--config', CONFIG])).out).split('\n');
    expect(nodes[0]).toMatch(/^узел +метка +графы$/);
    expect(nodes[1]).toMatch(/^write +— +hello$/); // no label: —
    const broken = await musher(['status', '--config', join(HELLO, 'nope.yaml')]);
    expect([broken.code, broken.err]).toEqual([
      2,
      expect.stringContaining(`нет конфига: ${join(HELLO, 'nope.yaml')} (укажи --config, MUSHER_CONFIG`),
    ]);
  });

  test("flows prints each node's routes as the scenario words them; nodes shows a label", async () => {
    const step: Work = { outcomes: ['ok'], step: (s) => ({ outcome: 'ok', state: s.state }) };
    const routes = { last: END, 'go.work': { ok: 'last', failed: retry('go.work', { max: 1, onLimit: 'last' }) } };
    const outer = fakeFlow('go.work', { last: step, 'go.work': { ...step, label: 'Работа' } }, routes);
    const { described } = await fakeScenario(new FakeScenario({ outer }));
    const lines = flowsLines(described).map(strip);
    expect(lines).toEqual([
      'outer (default)',
      '  start: go.work',
      '  last: → end',
      '  go.work: ok → last · failed → go.work, max 1 → last',
    ]);
    expect(nodesLines(described).map(strip)).toEqual([
      expect.stringMatching(/^узел +метка +графы$/),
      expect.stringMatching(/^last +— +outer$/),
      expect.stringMatching(/^go\.work +Работа +outer$/),
    ]);
  });

  helloTest("status shows a run's scenario; the list only when runs of several scenarios are there", async () => {
    const run = String(events((await musher(['run', '--dry-run', '--config', CONFIG, '--jsonl', 'x'])).out)[0]?.run);
    expect(strip((await musher(['status', run, '--config', CONFIG])).out)).toMatch(
      / сценарий {2}.*examples\/hello\/musher\.yaml/,
    );
    expect(strip((await musher(['status', '--config', CONFIG])).out)).not.toContain('сценарий');

    const table = runsTable([info('r2', '/a/musher.yaml'), info('r1', null)]).map(strip);
    expect(table[0]).toMatch(/сценарий$/);
    expect(table.slice(1).map((l) => l.split(/\s{2,}/).at(-1))).toEqual(['/a/musher.yaml', '—']);
  });

  test('prune --all names a worktree switched to another branch, and that its branch goes too', () => {
    const run = info('r1', null);
    const lines = pruneAllLines(
      [
        {
          run,
          worktrees: [
            { workdir: '/r/.worktrees/r-K-musher', branch: 'K-run', switched: 'K-other' },
            { workdir: '/q/.worktrees/q-K-musher', branch: 'K-run', switched: null },
          ],
        },
      ],
      [],
      false,
    ).map(strip);
    expect(lines).toContain('  /r/.worktrees/r-K-musher на ветке K-run, переключён на K-other (удалится и она)');
    expect(lines).toContain('  /q/.worktrees/q-K-musher на ветке K-run');
  });

  test('the list marks a dry run where it stands; a live run and one of an older musher (mode unknown) — nothing', () => {
    const done = { ...info('r3', null, true), status: 'done' as const, node: null };
    const table = runsTable([info('r1', null, true), done, info('r2', null, false), info('r0', null, null)]).map(strip);
    expect(table.slice(1).map((l) => l.split(/\s{2,}/)[3])).toEqual([
      'ждёт ответа · a · dry-run',
      'готово · dry-run',
      'ждёт ответа · a',
      'ждёт ответа · a',
    ]);
  });

  test("where a run stands in words — the terminal says them too, `идёт` is the list's own — painted by its state; the summary the same", () => {
    const at = (status: RunStatus): RunInfo => ({ ...info('r', null), status });
    const stopped = { ...at('done'), node: null, ending: { result: 'stopped' as const, node: 'gate' } };
    const rows = runsTable([at('waiting'), at('failed'), at('interrupted'), at('running'), stopped]);
    expect(rows.slice(1).map((l) => strip(l).split(/\s{2,}/)[3])).toEqual([
      'ждёт ответа · a',
      'упал · a',
      'прерван · a',
      'идёт · a',
      'остановлен на gate',
    ]);
    setColors(true);
    try {
      const painted = runsTable([at('waiting'), at('failed'), at('done'), at('interrupted')]).slice(1);
      expect(painted[0]).toContain(paint('ждёт ответа · a', 'yellow'));
      expect(painted[1]).toContain(paint('упал · a', 'red'));
      expect(painted[2]).toContain(paint('готово', 'dim'));
      expect(painted[3]).toContain('прерван · a'); // as it is
    } finally {
      setColors(false);
    }

    const detail = (more: Partial<RunDetail>): RunDetail => ({
      ...info('run-1', null),
      key: 'K-1',
      repo: '/r',
      data: null,
      workspace: null,
      waiting: null,
      skip: [],
      routes: [],
      summary: null,
      ...more,
    });
    expect(summary(detail({ status: 'failed', node: 'write' }), 30).map(strip)).toEqual([
      '── итог ──────────────────────',
      '  прогон  run-1',
      '  ключ    K-1',
      '  где     упал на write',
    ]);
    expect(
      summary(detail({ key: null, node: 'approve' }), 30)
        .map(strip)
        .at(-1),
    ).toBe('  где     стоит на approve');

    // more of the run (`status <run>`): in the same block, aligned, before the scenario's table
    const more = { режим: 'dry-run', сценарий: '~/x/musher.yaml', ждёт: 'Заметка готова' };
    const table = { columns: ['repo', 'MR'], rows: [['db', 'mr-1']] };
    const lines = summary(detail({ key: null, node: 'approve', summary: table }), 30, more).map(strip);
    expect(lines.slice(1)).toEqual([
      '  прогон    run-1',
      '  где       стоит на approve',
      '  режим     dry-run',
      '  сценарий  ~/x/musher.yaml',
      '  ждёт      Заметка готова',
      '  db',
      '    MR  mr-1',
    ]);

    // a value of several lines (an error, its reason under it) goes on at the value's column: inside the block
    const error = "the answer doesn't fit its schema:\n✖ Invalid input\n\n  → at plan";
    const failed = summary(detail({ status: 'failed', node: 'write' }), 30, { ошибка: error });
    expect(failed.map(strip).slice(1)).toEqual([
      '  прогон  run-1',
      '  ключ    K-1',
      '  где     упал на write',
      "  ошибка  the answer doesn't fit its schema:",
      '          ✖ Invalid input',
      '',
      '            → at plan',
    ]);
  });

  helloTest("status and discard work while the scenario doesn't start; resume says why it can't", async () => {
    const dir = copyHello('musher-broken-');
    const run = String(events((await musher(['run', '--dry-run', '--config', dir, '--jsonl', 'x'])).out)[0]?.run);
    writeFileSync(join(dir, 'scenario.ts'), 'process.exit(3);\n');

    const listed = strip((await musher(['status', '--config', dir])).out)
      .trimEnd()
      .split('\n');
    expect(listed[1]).toContain(run);
    expect(listed.at(-1)).toBe('Продолжить: musher resume <ключ или прогон>'); // the run waits: how to go on with it
    expect(strip((await musher(['status', run, '--config', dir])).out)).toContain(`прогон    ${run}`);
    const resumed = await musher(['resume', run, '--config', dir, '--dry-run']);
    expect([resumed.code, resumed.err]).toEqual([
      2,
      expect.stringContaining('scenario bun scenario.ts: scenario start: scenario exited ('),
    ]);
    expect((await musher(['discard', run, '--config', dir, '-y'])).code).toBe(0);
  });

  helloTest('the scenario is a directory, or $MUSHER_CONFIG', async () => {
    expect(strip((await musher(['flows', '--config', HELLO])).out)).toContain('hello (default)');
    process.env.MUSHER_CONFIG = HELLO;
    expect(strip((await musher(['flows'])).out)).toContain('hello (default)');
  });
});

describe("a scenario of one's own", () => {
  helloTest('anywhere: bin/musher from another directory, the scenario by $MUSHER_CONFIG', () => {
    const dir = copyHello('musher-scenario-');

    const out = execFileSync(join(ROOT, 'bin', 'musher'), ['run', '--dry-run', '--jsonl', 'x'], {
      cwd: tempDir(),
      env: { ...process.env, MUSHER_CONFIG: dir },
      input: json([APPROVE]).join('\n'),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'], // the hints and the summary (stderr) stay out of the test's output
      timeout: 60_000,
    });
    expect(events(out).at(-1)).toMatchObject({ kind: 'done', ending: 'done' });
  });

  helloTest("bin/musher through a chain of relative symlinks; a scenario that doesn't start: why, exit 2", () => {
    const dir = tempDir('musher-bin-');
    mkdirSync(join(dir, 'a'));
    symlinkSync(join(ROOT, 'bin', 'musher'), join(dir, 'a', 'musher'));
    symlinkSync(join('a', 'musher'), join(dir, 'm')); // relative, to a link
    const scenario = tempDir('musher-scenario-');
    writeFileSync(join(scenario, 'musher.yaml'), 'scenario: {command: [./missing-binary]}\n');

    const flows = spawnSync(join(dir, 'm'), ['flows', '--config', HELLO], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    const broken = spawnSync(join(dir, 'm'), ['flows', '--config', scenario], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });

    expect([flows.status, strip(flows.stdout)]).toEqual([0, expect.stringContaining('hello (default)')]);
    expect(broken.status).toBe(2);
    expect(strip(broken.stderr).trim()).toStartWith('scenario ./missing-binary: scenario start: scenario exited (');
  });
});

describe("the scenario's process (examples/hello)", () => {
  helloTest(
    "status --json: the run's detail — its data as the scenario gave it (base64), the form it waits on",
    async () => {
      const first = await musher(['run', '--dry-run', '--config', CONFIG, '--jsonl', 'x'], json([REDO]));
      const run = String(events(first.out)[0]?.run);
      const detail = JSON.parse((await musher(['status', run, '--json', '--config', CONFIG])).out) as Record<
        string,
        unknown
      >;
      expect(detail).toMatchObject({
        id: run,
        flow: 'hello',
        status: 'waiting',
        node: 'approve',
        request: 'x',
        waiting: { title: 'Заметка готова' },
      });
      const data = JSON.parse(Buffer.from(String(detail.data), 'base64').toString()) as unknown;
      expect(data).toEqual({ format: 1, note: 'Заметка, короче.', remarks: ['(approve) короче'] });
      const listed = JSON.parse((await musher(['status', '--json', '--config', CONFIG])).out) as { id: string }[];
      expect(listed.map((r) => r.id)).toEqual([run]);
      expect(await musher(['status', 'nope', '--json', '--config', CONFIG])).toMatchObject({
        code: 1,
        err: 'Прогона nope нет.\n',
      });
    },
  );

  helloTest("--dry-run-script: canned answers over musher.dry-run.yaml's", async () => {
    const script = join(tempDir('musher-script-'), 'answers.yaml');
    writeFileSync(script, 'agents:\n  write: [{text: Другая заметка.}]\n');
    const ran = await musher(
      ['run', '--dry-run', '--dry-run-script', script, '--config', CONFIG, '--jsonl', 'x'],
      json([APPROVE]),
    );
    expect(events(ran.out).find((e) => e.kind === 'waiting')).toMatchObject({
      form: { blocks: [{ text: 'Другая заметка.' }] },
    });
    expect((await musher(['run', '--dry-run-script', script, '--config', CONFIG, 'x'])).err).toContain(
      '--dry-run-script: only with --dry-run',
    );
  });

  helloTest(
    '--route goes to the scenario as typed and stays with the run; a resume with another is refused',
    async () => {
      const route = ['--route', 'approve:abort:end=done'];
      const first = await musher(['run', '--dry-run', ...route, '--config', CONFIG, '--jsonl', 'x']);
      const run = String(events(first.out)[0]?.run);
      const status = JSON.parse((await musher(['status', run, '--json', '--config', CONFIG])).out) as {
        routes: string[];
      };
      expect(status.routes).toEqual(['approve:abort:end=done']);
      const other = await musher(
        ['resume', run, '--dry-run', '--route', 'approve:abort:end=stopped', '--config', CONFIG, '--jsonl'],
        json([{ choice: 'abort' }]),
      );
      expect([other.code, other.err]).toEqual([2, expect.stringContaining('начат с --route approve:abort:end=done')]);
      const without = await musher(
        ['resume', run, '--dry-run', '--config', CONFIG, '--jsonl'],
        json([{ choice: 'abort' }]),
      );
      expect(events(without.out).at(-1)).toMatchObject({ kind: 'done', ending: 'done', node: 'approve' }); // abort ends as done
      const bad = await musher(['run', '--dry-run', '--route', 'approve:abort:size=1', '--config', CONFIG, 'x']);
      expect([bad.code, bad.err]).toEqual([2, expect.stringContaining('no field size')]); // the scenario's refusal (ERROR_REASON_INVALID_ROUTE)
    },
  );

  test("the contract is the whole tie: hello imports Node's modules, its own generated code and the gRPC runtime only", () => {
    const source = readFileSync(join(HELLO, 'scenario.ts'), 'utf8');
    const imports = new Bun.Transpiler({ loader: 'ts' }).scanImports(source).map((i) => i.path);
    expect(imports.length).toBeGreaterThan(0);
    const allowed = /^(node:|\.\/gen\/|@bufbuild\/protobuf(\/|$)|@connectrpc\/connect(-node)?$)/;
    expect(imports.filter((path) => !allowed.test(path))).toEqual([]);
  });

  test("a scenario that doesn't start: the command says why, exit 2", async () => {
    const dir = tempDir('musher-nostart-');
    writeFileSync(join(dir, 'musher.yaml'), 'scenario: {command: [./missing-binary]}\n');
    const ran = await musher(['flows', '--config', dir]);
    expect([ran.code, ran.err]).toEqual([
      2,
      expect.stringContaining('scenario ./missing-binary: scenario start: scenario exited ('),
    ]);
  });
});

describe('musher doctor', () => {
  const runtime = { sbx: { binary: '/usr/bin/true' } };

  test('replaces check and documents the scenario-only mode', async () => {
    const help = await musher(['--help']);
    expect(help.out).toContain('doctor');
    expect(help.out).not.toMatch(/^\s+check\s/m);
    const options = await musher(['doctor', '--help']);
    expect(options.out).toContain('--scenario');
    expect(options.out).toContain('--config');
    const unknown = await musher(['check']);
    expect(unknown.code).not.toBe(0);
    expect(unknown.err).toContain("unknown command 'check'");
  });

  test('doctor skips a missing scenario unless --scenario requires one', async () => {
    const dir = tempDir('musher-doctor-');
    writeFileSync(join(dir, 'musher.yaml'), JSON.stringify({ runtime }));
    const full = await musher(['doctor', '--config', dir]);
    expect(full.code).toBe(0);
    expect(full.out).toContain('· scenario');
    expect(full.out).toContain('✓ sbx network policy');
    const only = await musher(['doctor', '--scenario', '--config', dir]);
    expect([only.code, only.err]).toEqual([2, expect.stringContaining('no scenario:')]);
    writeFileSync(join(dir, 'musher.yaml'), 'scenario: {}\n');
    expect((await musher(['doctor', '--scenario', '--config', dir])).code).toBe(2);
    expect((await musher(['doctor', '--config', dir])).code).toBe(2);
  });

  test('doctor reports a long socket path and an unusable TMPDIR separately from scenario failures', () => {
    const dir = tempDir('musher-doctor-');
    const config = join(dir, 'musher.yaml');
    writeFileSync(config, JSON.stringify({ scenario: { command: ['private-command'] }, runtime }));
    const long = join(dir, 'x'.repeat(MAX_SOCKET_PATH));
    mkdirSync(long);
    for (const tmp of [long, config]) {
      const full = spawnSync(join(ROOT, 'bin', 'musher'), ['doctor', '--config', config], {
        cwd: dir,
        env: { ...process.env, TMPDIR: tmp },
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(full.status).toBe(1);
      expect(full.stdout).toContain('TMPDIR');
      const problem = tmp === long ? `socket path exceeds ${MAX_SOCKET_PATH} bytes` : 'could not create';
      expect(full.stdout).toContain(problem);
      expect(full.stdout).toContain('✓ sbx network policy');
      expect(full.stdout + full.stderr).not.toContain('doctor --scenario');
      expect(full.stdout + full.stderr).not.toContain('private-command');
      expect(full.stdout + full.stderr).not.toContain(dir);
    }
    expect(readdirSync(long)).toEqual([]);
  });

  test('doctor reports a failed scenario and independent checks without leaking child output', async () => {
    const dir = tempDir('musher-doctor-');
    const script = 'echo "$MUSHER_SCENARIO_STATE_DIR" > state-path; echo private-scenario-output >&2; exit 3';
    const config = { scenario: { command: ['/bin/sh', '-c', script] }, runtime };
    writeFileSync(join(dir, 'musher.yaml'), JSON.stringify(config));
    const full = await musher(['doctor', '--config', dir]);
    expect(full.code).toBe(1);
    expect(full.out).toContain('✗ scenario');
    expect(full.out).toContain('musher doctor --scenario');
    expect(full.out).toContain('✓ sbx network policy');
    expect(full.out + full.err).not.toContain('private-scenario-output');
    const path = readFileSync(join(dir, 'state-path'), 'utf8').trim();
    expect(path).not.toBe('');
    expect(existsSync(path)).toBe(false);
    const only = await musher(['doctor', '--scenario', '--config', dir]);
    expect(only.code).toBe(2);
    expect(readFileSync(join(dir, 'state-path'), 'utf8').trim()).toBe(process.env.MUSHER_STATE_DIR!);
  });

  helloTest(
    "doctor --scenario: the scenario describes its flows and the supervisor's files are there without a run",
    async () => {
      const checked = await musher(['doctor', '--scenario', '--config', CONFIG]);
      expect([checked.code, strip(checked.out).split('\n')]).toEqual([
        0,
        ['✓ hello', expect.stringMatching(/^✓ supervisor: .*agents\/supervisor\.md, встроенный промпт$/), ''],
      ]);
      const dir = copyHello('musher-doctor-');
      writeFileSync(join(dir, 'scenario.ts'), 'process.exit(3);\n');
      const broken = await musher(['doctor', '--scenario', '--config', dir]);
      expect([broken.code, broken.err]).toEqual([2, expect.stringContaining('scenario start: scenario exited (')]);
    },
  );

  helloTest('doctor includes scenario flows and environment checks without a provider', async () => {
    const dir = copyHello('musher-doctor-');
    const config = { scenario: { command: ['bun', 'scenario.ts'] }, runtime };
    writeFileSync(join(dir, 'musher.yaml'), JSON.stringify(config));
    const full = await musher(['doctor', '--config', dir]);
    expect(full.code).toBe(0);
    expect(full.out).toContain('✓ hello');
    expect(full.out).toContain('✓ sbx network policy');
    expect(full.out).not.toContain('claude login');
  });
});

describe('Ctrl+O', () => {
  /** A view that keeps what Ctrl+O would call and what it prints. */
  function editorView() {
    const printed: string[] = [];
    let open: (() => void) | null = null;
    const view = {
      event: () => undefined,
      ask: async () => null,
      refused: () => undefined,
      print: (lines: readonly string[]) => void printed.push(...lines.map(strip)),
      live: () => undefined,
      editor: (fn: () => void) => void (open = fn),
      signal: new AbortController().signal,
      columns: 80,
      close: async () => undefined,
    };
    return { view, printed, press: () => open?.() };
  }

  test("the editor of musher.yaml on the run's worktree, the path its first argument; none set, or no worktree yet — said so", async () => {
    const { CliSession } = await import('../src/cli/session.ts');
    const workspace: Work = {
      outcomes: ['done'],
      step(s) {
        const made = s.do({ git: { worktree: { name: 't', branch: 't-editor' } } }).git as { worktree: unknown };
        return { outcome: 'done', state: { ...s.state, workspace: made.worktree } };
      },
    };
    const look: Work = {
      outcomes: ['ok'],
      step: (s) => (s.do({ ask: { title: 'Look', choices: [{ name: 'ok' }] } }), { outcome: 'ok', state: s.state }),
    };
    const settings = loadSettings(HELLO, { dryRun: true });
    const fake = new FakeScenario({ w: fakeFlow('workspace', { workspace, look }, { workspace: 'look', look: END }) });
    const engine = { scenario: () => fake };

    const none = editorView();
    const plain = await CliSession.open({ settings, editor: null, view: none.view, engine });
    none.press();
    expect(none.printed).toEqual(['редактор не задан: editor в musher.yaml (например `editor: zed`)']);
    await plain.close();

    const set = editorView();
    const session = await CliSession.open({ settings, editor: 'true --wait', view: set.view, engine });
    set.press(); // no run yet: nothing to open
    expect(set.printed).toEqual(['рабочей копии ещё нет: Ctrl+O откроет её, когда прогон дойдёт до репо']);
    await session.start('x', tempDir('musher-editor-repo-')); // the worktree made, the form left unanswered
    set.printed.length = 0;
    set.press();
    expect(set.printed).toEqual([expect.stringMatching(/^→ true \/\S+\/\.worktrees\/[^/]+-t-musher$/)]);
    await session.close();
  });
});

describe("the end's hints", () => {
  const look: Work = {
    outcomes: ['ok'],
    step: (s) => (s.do({ ask: { title: 'Look', choices: [{ name: 'ok' }] } }), { outcome: 'ok', state: s.state }),
  };
  const boom: Work = {
    outcomes: ['ok'],
    step: (s) => {
      s.do({ say: { text: 'hi' } });
      throw new Error('boom\n✖ the detail');
    },
  };
  const work: Work = {
    outcomes: ['ok'],
    step: (s) => (s.do(agentCall('writer', 'Work.')), { outcome: 'ok', state: s.state }),
  };

  /**
   * What a CLI session prints when its run of `flow` stops, on a dry-run engine or a live one, and the run: the form
   * left unanswered (`look`), the node failed (`boom`), Ctrl-C while the agent works (`work`); `told` — the view was
   * told the engine is a dry run's when the session opened.
   */
  async function ended(
    flow: string,
    dryRun: boolean,
  ): Promise<{ run: string | null; printed: string[]; told: boolean }> {
    const { CliSession } = await import('../src/cli/session.ts');
    const fake = new FakeScenario({
      look: fakeFlow('look', { look }, { look: END }),
      boom: fakeFlow('boom', { boom }, { boom: END }),
      work: fakeFlow('work', { work }, { work: END }),
    });
    const ctrlC = new AbortController();
    const printed: string[] = [];
    let told = false;
    const view = {
      event: () => undefined,
      ask: async () => null,
      refused: () => undefined,
      print: (lines: readonly string[]) => void printed.push(...lines.map(strip)),
      live: () => undefined,
      showDryRun: () => void (told = true),
      signal: ctrlC.signal,
      columns: 80,
      close: async () => undefined,
    };
    const runner = () => ({
      run: () => {
        ctrlC.abort(); // pressed while the agent works
        return Promise.reject(new DOMException('aborted', 'AbortError'));
      },
    });
    const settings = loadSettings(HELLO, { dryRun });
    const session = await CliSession.open({ settings, view, engine: { scenario: () => fake, runner } });
    const toldAtOpen = told; // before anything ran
    try {
      const { run } = await session.start('x', tempDir('musher-hint-repo-'), flow);
      return { run, printed, told: toldAtOpen };
    } finally {
      await session.close();
    }
  }

  test('a dry run: each command to go on with it says --dry-run; a live run: none does', async () => {
    const waiting = await ended('look', true);
    expect(waiting.printed).toEqual([`Ждёт ответа: musher resume --dry-run ${waiting.run}`]);
    expect(waiting.told).toBe(true); // the view says the dry run from its first screen
    const interrupted = await ended('work', true);
    expect(interrupted.printed).toEqual([`Прервано. Продолжить: musher resume --dry-run ${interrupted.run}`]);
    const failed = await ended('boom', true);
    expect(failed.printed).toEqual([
      expect.stringMatching(/^✗ Ошибка: .*boom$/), // the error's first line: the headline
      '  ✖ the detail', // its other lines under it
      `Повторить с упавшего шага: musher resume --dry-run ${failed.run}`,
    ]);

    const live = await ended('look', false);
    expect(live.printed).toEqual([`Ждёт ответа: musher resume ${live.run}`]);
    expect(live.told).toBe(false);
    const liveFailed = await ended('boom', false);
    expect(liveFailed.printed.at(-1)).toBe(`Повторить с упавшего шага: musher resume ${liveFailed.run}`);
  });
});
