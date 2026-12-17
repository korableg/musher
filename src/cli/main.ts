/**
 * The `musher` command line: run, resume, status, errors, discard, prune, flows, nodes, check, doctor. `main(argv, io)`
 * returns the exit code; `app.ts` is the process entry. The view is the Ink terminal when stdin and stdout are
 * terminals, plain lines otherwise, or JSON lines with `--jsonl`; `run` in a truecolor terminal opens with the splash
 * in front of Ink (`splashPlays`, `splash.ts`).
 */

import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { Command, CommanderError, Option } from 'commander';
import { ConfigError, durationMs } from '../config/model.ts';
import { dryRunScriptPath, loadSettings, type Settings, type SettingsOverrides } from '../config/settings.ts';
import { errorMessage } from '../core/errors.ts';
import { Engine, type OpenOptions } from '../engine/api.ts';
import { FlowError, RunMissing } from '../engine/errors.ts';
import { RunBusy } from '../engine/lease.ts';
import { loadScenario } from '../engine/scenario.ts';
import { FormError } from '../flow/form.ts';
import { loadScript, type DryRunScript } from '../provider/dry_run.ts';
import type { Described } from '../scenario/visit.ts';
import { paint, setColors } from './ansi.ts';
import {
  checkLines,
  doctorLines,
  errorLines,
  flowsLines,
  nodesLines,
  pruneAllLines,
  pruneLines,
  runsTable,
  runStatus,
  storeLines,
  type Doomed,
} from './commands.ts';
import { CLI_KEYS, cliConfig } from './config.ts';
import { journalCsv, journalMarkdown } from './journal_export.ts';
import { JsonlView } from './jsonl.ts';
import { PlainView, yes } from './plain.ts';
import { CliSession, EXIT_CODE, type View, type ViewOptions } from './session.ts';
import type { Passport } from './splash.ts';
import { terminalOptions, terminalStatus } from './terminal.ts';
import { columnsOf } from './text.ts';
import { VERSION } from './version.ts';

export interface Io {
  stdin: Readable & { isTTY?: boolean };
  stdout: Writable & { isTTY?: boolean; columns?: number; rows?: number };
  stderr: Writable;
  cwd: string;
}

interface ConfigOptions {
  config?: string;
}

interface CommonOptions extends ConfigOptions {
  set: string[];
  dryRun?: boolean;
  verbose?: boolean;
  jsonl?: boolean;
  base?: string;
  route: string[];
  dryRunScript?: string;
}

/** What the commands share: the process's streams, and the exit code `main` returns. */
class Cli {
  code: number = EXIT_CODE.ok;

  constructor(readonly io: Io) {}

  print(lines: readonly string[], to: Writable = this.io.stdout): void {
    for (const line of lines) to.write(`${line}\n`);
  }

  /** Why the command can't go on, on stderr in red (as a config's error is); the exit code for it. */
  refuse(line: string): number {
    this.print([paint(line, 'red')], this.io.stderr);
    return EXIT_CODE.failed;
  }
}

export async function main(argv: readonly string[], io: Io = processIo()): Promise<number> {
  // first thing: the help is painted too
  setColors(Boolean(io.stdout.isTTY) && !process.env.NO_COLOR && !argv.includes('--jsonl'));
  const cli = new Cli(io);
  const program = new Command('musher')
    .description(
      "Flows of agents, commands and the developer's decisions: " +
        'the scenario says who does what and what follows what, musher.yaml where and how it runs.',
    )
    .version(VERSION)
    .exitOverride()
    .configureOutput({ writeOut: (s) => io.stdout.write(s), writeErr: (s) => io.stderr.write(s) });
  addRun(program, cli);
  addResume(program, cli);
  addStatus(program, cli);
  addErrors(program, cli);
  addDiscard(program, cli);
  addPrune(program, cli);
  addReading(program, cli, 'flows', 'Every flow of the scenario: where each outcome of each node leads.', (s) =>
    withScenario(s, flowsLines),
  );
  addReading(program, cli, 'nodes', 'The nodes of the flows: label, kind, flows.', (s) => withScenario(s, nodesLines));
  addCheck(program, cli);
  addDoctor(program, cli);
  try {
    await program.parseAsync([...argv], { from: 'user' });
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    if (error instanceof RunMissing) return cli.refuse(error.message);
    if (!(error instanceof ConfigError || error instanceof FlowError || error instanceof FormError)) throw error;
    cli.print([paint(error.message, 'red')], io.stderr);
    return EXIT_CODE.config;
  }
  return cli.code;
}

function addRun(program: Command, cli: Cli): void {
  withCommon(
    program
      .command('run [task...]')
      .description("Start a new run; the task is the run's input.request (what an empty one means is the scenario's)."),
  )
    .option('--flow <name>', 'a flow of the scenario (default: its default)')
    .option('--skip <node>', 'pass this node by (the scenario routes it on); repeatable', collect, [])
    .option('--repo <path>', 'the repo the run is about (default: the current dir)')
    .option('--attach <path>', 'a file for the task (a screenshot, a log): the agents get it; repeatable', collect, [])
    .action(
      async (
        task: string[],
        opts: CommonOptions & { flow?: string; skip: string[]; repo?: string; attach: string[] },
      ) => {
        const repo = resolve(cli.io.cwd, opts.repo ?? '.');
        const attach = opts.attach.map((path) => resolve(cli.io.cwd, path));
        const work = (session: CliSession) => session.start(task.join(' '), repo, opts.flow, attach);
        cli.code = await drive(load(opts, { skip: opts.skip }), opts, cli.io, work, { repo });
      },
    );
}

function addResume(program: Command, cli: Cli): void {
  withCommon(
    program
      .command('resume [run]')
      .description('Go on with a stopped run: its key or id; none — the only unfinished one, or a choice.'),
  ).action(async (which: string | undefined, opts: CommonOptions) => {
    cli.code = await drive(load(opts), opts, cli.io, async (session, view) => {
      if (which !== undefined) return session.resume(which);
      const id = await pick(session.engine, opts, cli.io, view);
      if (id === null) return { code: EXIT_CODE.failed, run: null };
      return session.resume({ id });
    });
  });
}

interface ErrorFlags extends ConfigOptions {
  limit?: string;
  unresolved?: boolean;
  outcomes?: boolean;
  json?: boolean;
}

function addErrors(program: Command, cli: Cli): void {
  withConfig(program.command('errors [run]').description('Failures and retries by run, including recovered steps.'))
    .option('--limit <n>', 'inspect the last n updated runs (default: 10)')
    .option('--unresolved', 'only failures with the step still pending')
    .option('--outcomes', "also show the scenario's checkpoint outcomes separately")
    .option('--json', 'as JSON with masked diagnostics and timestamps for each attempt')
    .action((which: string | undefined, opts: ErrorFlags) =>
      withEngine(load({ ...opts, set: [], route: [] }), async (engine) => {
        if (opts.limit !== undefined && which !== undefined) {
          cli.code = cli.refuse('--limit применяется только к списку прогонов.');
          return;
        }
        if (opts.limit !== undefined && !/^[1-9]\d*$/.test(opts.limit)) {
          cli.code = cli.refuse('--limit должен быть положительным целым числом.');
          return;
        }
        const reports = engine.errors({
          run: which,
          limit: opts.limit === undefined ? undefined : Number(opts.limit),
          unresolved: opts.unresolved,
          outcomes: opts.outcomes,
        });
        cli.print(opts.json ? [JSON.stringify(reports)] : errorLines(reports));
      }),
    );
}

interface StatusFlags extends ConfigOptions {
  json?: boolean;
  journal?: boolean;
  format?: 'csv' | 'md';
}

function addStatus(program: Command, cli: Cli): void {
  withConfig(program.command('status [run]').description('Every run, the latest first; or where one stands.'))
    .option(
      '--json',
      "as JSON: the runs, or the run's detail (its data as base64, the form it waits on, its skips, its summary)",
    )
    .option(
      '--journal',
      "the run's journal as its supervisor reads it now; with --json: its entries, oldest first (secrets masked)",
    )
    .addOption(new Option('--format <format>', 'export the journal to stdout').choices(['csv', 'md']).conflicts('json'))
    // the scenario isn't needed: status works with a broken one
    .action((which: string | undefined, opts: StatusFlags) =>
      withEngine(load({ ...opts, set: [], route: [] }), async (engine) => {
        if (opts.format && !opts.journal) {
          cli.code = cli.refuse('--format применяется только с --journal.');
          return;
        }
        if (opts.journal) {
          if (which === undefined)
            cli.code = cli.refuse('--journal — только для прогона: musher status <прогон> --journal');
          else cli.code = await printJournal(cli, engine, which, opts);
          return;
        }
        if (which === undefined) return cli.print(opts.json ? [JSON.stringify(engine.status())] : runsList(engine));
        const detail = await engine.detail(which);
        if (detail === undefined) throw new RunMissing(engine.redact(which));
        cli.print(opts.json ? [JSON.stringify(detail)] : runStatus(engine, detail, columnsOf(cli.io.stdout)));
      }),
    );
}

/** How to go on with a run, any of them: `resume` with its key or id. */
const RESUME_USAGE = 'musher resume <ключ или прогон>';

/** `status`'s list: the runs' table, and how to go on with one while any is unfinished. */
function runsList(engine: Engine): string[] {
  const runs = engine.status();
  const lines = runsTable(runs);
  if (runs.some((run) => run.status !== 'done')) lines.push(paint(`Продолжить: ${RESUME_USAGE}`, 'dim'));
  return lines;
}

/**
 * `status <run> --journal`: the journal as the supervisor would get it now, or its entries in the selected format — the
 * sandbox's secrets masked in every text.
 */
async function printJournal(cli: Cli, engine: Engine, which: string, opts: StatusFlags): Promise<number> {
  const redact = (text: string) => engine.redact(text);
  if (opts.json || opts.format) {
    const entries = engine.journal(which);
    if (entries === undefined) throw new RunMissing(redact(which));
    if (opts.format === 'csv') cli.io.stdout.write(journalCsv(entries, redact));
    else if (opts.format === 'md') cli.io.stdout.write(journalMarkdown(which, entries, redact));
    else {
      // each text masked on its own: a mask over the whole line could eat the JSON's quotes
      const masked = (_key: string, value: unknown) => (typeof value === 'string' ? redact(value) : value);
      cli.print([JSON.stringify(entries, masked)]);
    }
    return EXIT_CODE.ok;
  }
  const view = await engine.view(which);
  if (view === null) throw new RunMissing(redact(which));
  cli.print([engine.redact(view.vars.journal)]);
  return EXIT_CODE.ok;
}

function addDiscard(program: Command, cli: Cli): void {
  withConfig(
    program
      .command('discard <run>')
      .description('Remove a run: its worktrees and branches (their commits too) and its state.'),
  )
    .option('-y, --yes', "don't ask")
    .action(async (which: string, opts: ConfigOptions & { yes?: boolean }) => {
      cli.code = await withEngine(load({ ...opts, set: [], route: [] }), async (engine) => {
        const id = engine.resolve(which);
        if (id === undefined) throw new RunMissing(engine.redact(which));
        const owner = engine.owner({ id });
        if (owner !== null) return cli.refuse(new RunBusy(id, owner).message);
        cli.print(
          engine
            .worktrees({ id })
            .map((t) => `  worktree ${paint(t.workdir, 'bold')} на ветке ${paint(t.branch, 'bold')}`),
        );
        const asked = `Удалить прогон ${id} вместе с его worktree и ветками (коммиты пропадут)? [y/N] `;
        if (!opts.yes && !yes((await question(cli.io, asked)) ?? '', false)) return EXIT_CODE.failed;
        await engine.discard({ id });
        cli.print([`Прогон ${id} удалён.`]);
        return EXIT_CODE.ok;
      });
    });
}

/**
 * `prune`: the state database cleaned by hand — the done runs older than the cutoff (`--older-than`, else musher.yaml
 * `prune.older_than`) removed, the other runs' checkpoints cut to the last, the file's space given back; `--dry-run`
 * says the same and changes nothing. `--all`: every run, unfinished too (`pruneAll`).
 */
function addPrune(program: Command, cli: Cli): void {
  withConfig(
    program
      .command('prune')
      .description(
        "Clean the state by hand: done runs not updated for a while removed with all of theirs, the other runs' " +
          'checkpoints cut to the last one, the database file compacted. Unfinished runs stay (musher discard), ' +
          'unless --all.',
      ),
  )
    .option(
      '--older-than <duration>',
      'done runs not updated for this long: <n>d or <n>h (default: prune.older_than, 7d)',
    )
    .option(
      '--all',
      'every run, unfinished too, whatever its age: each as musher discard (its VM, worktrees and branches with ' +
        'their commits, its state)',
    )
    .option('-y, --yes', "with --all: don't ask")
    .option('--dry-run', 'only say what would be removed')
    .action(async (opts: ConfigOptions & { olderThan?: string; all?: boolean; yes?: boolean; dryRun?: boolean }) => {
      // the scenario isn't needed, nor the dry run's settings: the flag is prune's own
      cli.code = await withEngine(load({ config: opts.config, set: [], route: [] }), async (engine) => {
        const dryRun = opts.dryRun ?? false;
        if (opts.all) {
          if (opts.olderThan !== undefined)
            return cli.refuse('--all удаляет прогоны любого возраста: без --older-than.');
          return pruneAll(cli, engine, dryRun, opts.yes ?? false);
        }
        const olderThan = opts.olderThan === undefined ? null : durationMs(opts.olderThan, '--older-than');
        const age = olderThan ?? durationMs(engine.settings.config.prune.older_than, 'prune.older_than');
        cli.print(pruneLines(await engine.prune(age, { dryRun }), dryRun, new Date()));
        return EXIT_CODE.ok;
      });
    });
}

/**
 * `prune --all`: every run gone as `discard` takes one — its VM, worktrees and branches (their commits too), state and
 * attachments —, done or not, whatever its age; then the store compacted. A run another live process drives stays.
 * Asked once for all unless `assumeYes`; a run that fails to go is said and the rest go on (the exit code: failed).
 */
async function pruneAll(cli: Cli, engine: Engine, dryRun: boolean, assumeYes: boolean): Promise<number> {
  const busy: { id: string; pid: number }[] = [];
  const doomed: Doomed[] = [];
  for (const run of engine.status()) {
    const owner = engine.owner({ id: run.id });
    if (owner !== null) busy.push({ id: run.id, pid: owner.pid });
    else doomed.push({ run, worktrees: engine.worktrees({ id: run.id }) });
  }
  cli.print(pruneAllLines(doomed, busy, dryRun));
  if (dryRun) {
    cli.print(['(dry run: ничего не изменено)']);
    return EXIT_CODE.ok;
  }
  if (doomed.length && !assumeYes) {
    const asked = `Удалить прогоны (${doomed.length}) вместе с их worktree и ветками (коммиты пропадут)? [y/N] `;
    if (!yes((await question(cli.io, asked)) ?? '', false)) return EXIT_CODE.failed;
  }
  let failed = 0;
  for (const { run } of doomed) {
    try {
      await engine.discard({ id: run.id });
      cli.print([`Прогон ${run.id} удалён.`]);
    } catch (error) {
      failed++;
      cli.print([paint(`Прогон ${run.id} не удалён: ${errorMessage(error)}`, 'red')], cli.io.stderr);
    }
  }
  // the cutoff at the epoch: no run goes here — a done one whose discard failed keeps its state with its worktrees
  const compacted = await engine.prune(Date.now());
  cli.print(storeLines(compacted, false));
  return failed ? EXIT_CODE.failed : EXIT_CODE.ok;
}

/** A command that only prints what it reads from the scenario. */
function addReading(
  program: Command,
  cli: Cli,
  name: string,
  description: string,
  lines: (settings: Settings) => Promise<string[]>,
): void {
  withConfig(program.command(name).description(description)).action(async (opts: ConfigOptions) =>
    cli.print(await lines(load({ ...opts, set: [], route: [] }))),
  );
}

/** `work` on what the scenario describes: its process started and ended around it. */
async function withScenario<T>(settings: Settings, work: (described: Described) => T | Promise<T>): Promise<T> {
  const loaded = await loadScenario(settings);
  try {
    return await work(loaded.described);
  } finally {
    await loaded.close();
  }
}

function addCheck(program: Command, cli: Cli): void {
  withConfig(
    program
      .command('check')
      .description(
        'Check the scenario without running it: musher.yaml loads, the scenario starts and describes its flows.',
      ),
  ).action(async (opts: ConfigOptions) => {
    const settings = load({ ...opts, set: [], route: [] });
    cli.print(await withScenario(settings, (described) => checkLines(settings, described)));
  });
}

function addDoctor(program: Command, cli: Cli): void {
  withConfig(program.command('doctor').description('Check sbx and provider credentials for a live run.')).action(
    async (opts: ConfigOptions) => {
      const result = await doctorLines(load({ ...opts, set: [], route: [] }));
      cli.print(result.lines);
      if (!result.ok) cli.code = EXIT_CODE.failed;
    },
  );
}

function withConfig(command: Command): Command {
  return command.option(
    '--config <path>',
    'the scenario: its musher.yaml or directory (default $MUSHER_CONFIG, else ~/.musher/musher.yaml)',
  );
}

/** The options of the commands that drive a run. */
function withCommon(command: Command): Command {
  return withConfig(command)
    .option('--set <name=value>', 'override a param (a yaml value); repeatable', collect, [])
    .option('--dry-run', 'canned agents (musher.dry-run.yaml), no commands, scratch repos')
    .option('-v, --verbose', "agents' messages whole")
    .option('--jsonl', 'events as JSON lines on stdout, answers as JSON lines on stdin')
    .option('--base <ref>', 'branch the worktrees from this ref')
    .option(
      '--route <node:outcome:field=value>',
      'change one route (tests, experiments), as the scenario reads it — e.g. goto, return, then, reset, max, on_limit, ' +
        "outcome; a resume keeps the run's",
      collect,
      [],
    )
    .option('--dry-run-script <path>', "canned answers over musher.dry-run.yaml's (its agents: and commands: by node)");
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function load(opts: CommonOptions, more: SettingsOverrides = {}): Settings {
  return loadSettings(
    opts.config ?? null,
    { set: opts.set, dryRun: opts.dryRun, baseRef: opts.base ?? null, ...more },
    CLI_KEYS,
  );
}

/** What `--route` (as typed: the scenario reads it) and `--dry-run-script` change of the engine. */
function engineOptions(settings: Settings, opts: CommonOptions): Partial<OpenOptions> {
  const routes = opts.route;
  if (opts.dryRunScript === undefined) return { routes };
  if (!settings.dryRun) throw new ConfigError('--dry-run-script: only with --dry-run');
  const path = resolve(opts.dryRunScript);
  if (!existsSync(path)) throw new ConfigError(`--dry-run-script: no file ${path}`);
  return { routes, script: overlay(loadScript(dryRunScriptPath(settings.config)), loadScript(path)) };
}

/** `extra`'s agents and commands over `base`'s, node by node. */
function overlay(base: DryRunScript, extra: DryRunScript): DryRunScript {
  return { agents: { ...base.agents, ...extra.agents }, commands: { ...base.commands, ...extra.commands } };
}

/** `work` on the engine of `settings`, closed after it however it ends. */
async function withEngine<T>(settings: Settings, work: (engine: Engine) => Promise<T>): Promise<T> {
  const engine = await Engine.open({ settings });
  try {
    return await work(engine);
  } finally {
    await engine.close();
  }
}

/** What decides whether a new run opens with the splash (`splashPlays`). */
export interface SplashWhen {
  /** The Ink view: not `--jsonl`, stdin and stdout are terminals. */
  interactive: boolean;
  /** musher.yaml `splash`, `MUSHER_SPLASH=off` taken (`cliConfig`). */
  splash: boolean;
  /** `NO_COLOR`, `COLORTERM`. */
  env: Readonly<Record<string, string | undefined>>;
  /** The window's size. */
  columns?: number;
  rows?: number;
}

/** The smallest window the splash plays in. */
const SPLASH_WINDOW = { columns: 80, rows: 24 } as const;

/**
 * A new run opens with the splash: in the Ink view, colours on (no `NO_COLOR`) and the terminal saying truecolor
 * (`COLORTERM` `truecolor` or `24bit`), a window of 80×24 at least, the splash not turned off.
 */
export function splashPlays(when: SplashWhen): boolean {
  const truecolor = when.env.COLORTERM === 'truecolor' || when.env.COLORTERM === '24bit';
  const room = (when.columns ?? 0) >= SPLASH_WINDOW.columns && (when.rows ?? 0) >= SPLASH_WINDOW.rows;
  return when.interactive && when.splash && !when.env.NO_COLOR && truecolor && room;
}

/** What a new run (`run`, not `resume`) brings to the view: its repo, for the splash's passport. */
interface NewRun {
  repo: string;
}

/**
 * The splash's passport when the invocation opens with it, else null: for a new run only (`run`; null — a resume,
 * which never does) and when the splash plays (`splashPlays`). The scenario is the directory of its musher.yaml (the
 * real file's); the mode is the settings' (see `Passport`).
 */
export function splashPassport(run: NewRun | null, settings: Settings, when: SplashWhen): Passport | null {
  if (run === null || !splashPlays(when)) return null;
  return { scenario: basename(settings.config.baseDir), dryRun: settings.dryRun, repo: run.repo };
}

/**
 * A session on the right view, `work` done in it, the exit code. `run`: a new run's repo (the splash's passport); null
 * for a resume.
 */
async function drive(
  settings: Settings,
  opts: CommonOptions,
  io: Io,
  work: (session: CliSession, view: View) => Promise<{ code: number }>,
  run: NewRun | null = null,
): Promise<number> {
  const started = performance.now() / 1000; // the status line's clock counts from here
  const engine = engineOptions(settings, opts);
  const { editor, status, splash } = cliConfig(settings.config.path);
  const interactive = !opts.jsonl && Boolean(io.stdin.isTTY && io.stdout.isTTY);
  const { columns, rows } = io.stdout;
  const passport = splashPassport(run, settings, { interactive, splash, env: process.env, columns, rows });
  const view: View = opts.jsonl
    ? new JsonlView(io.stdin, io.stdout, io.stderr)
    : interactive
      ? await terminalView(io, { verbose: opts.verbose, editor, started }, passport)
      : new PlainView({ verbose: opts.verbose, columns: columnsOf(io.stdout), editor }, io.stdin, io.stdout);
  const onSignal = () => view.interrupt?.();
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const session = await CliSession.open({
      settings,
      view,
      interactive,
      editor,
      engine,
      dryRunDelay: settings.dryRun && interactive ? 0.15 : 0,
    });
    // the terminal's status only on a TTY, never with --jsonl: its stdout is the events
    const options = interactive ? terminalOptions(status.terminal, process.env) : null;
    const terminal = options && terminalStatus(session.engine, (data) => void io.stdout.write(data), options);
    try {
      return (await work(session, view)).code;
    } finally {
      await terminal?.close();
      await session.close();
    }
  } finally {
    // the view closed however the session went, a session that failed to open too: no scene left playing
    try {
      await view.close();
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
  }
}

/**
 * The terminal's view: Ink, behind `run`'s splash when it plays (`passport`; `splash.ts` is loaded only then). Ink's
 * module loads while the scene plays, so the screen the splash clears gets Ink's first frame at once; its status line
 * counts the time from `started`. Ink knows nothing of the splash: the splash links the run's signal to Ink's own.
 */
async function terminalView(
  io: Io,
  options: ViewOptions & { started: number },
  passport: Passport | null,
): Promise<View> {
  const ui = import('./ui.tsx');
  const ink = async (): Promise<View> => (await ui).InkView.open({ ...options, stdout: io.stdout, stdin: io.stdin });
  if (passport === null) return ink();
  void ui.catch(() => undefined); // a failed load is thrown where Ink opens; not unhandled when it never does
  const { SplashView } = await import('./splash.ts');
  return SplashView.open({ stdin: io.stdin, stdout: io.stdout, realView: ink, passport });
}

/**
 * `resume` without a run: the only unfinished one, or the developer picks from a numbered list — through the view, so
 * the choice and the forms after it read one input. The end of input picks nothing.
 */
async function pick(engine: Engine, opts: CommonOptions, io: Io, view: View): Promise<string | null> {
  const unfinished = engine.unfinished();
  if (!unfinished.length) {
    io.stderr.write('Незавершённых прогонов нет. Новый: musher run\n');
    return null;
  }
  const [only] = unfinished;
  if (unfinished.length === 1 && only) return only.id;
  if (opts.jsonl) {
    io.stderr.write(`Незавершённых прогонов несколько: ${RESUME_USAGE}\n`);
    return null;
  }
  const ask = (prompt: string) => (view.line ? view.line(prompt) : question(io, prompt));
  view.print(runsTable(unfinished));
  for (;;) {
    const typed = await ask('Какой продолжить [1] ');
    if (typed === null) {
      io.stderr.write('Прогон не выбран.\n');
      return null;
    }
    const answer = typed.trim() || '1';
    const chosen = unfinished[Number(answer) - 1];
    if (/^\d+$/.test(answer) && chosen) return chosen.id;
    view.print([`Выбери номер от 1 до ${unfinished.length}`]);
  }
}

/** One line of stdin under `prompt` (a reader of its own: only where nothing else reads stdin); null at its end. */
async function question(io: Io, prompt: string): Promise<string | null> {
  const rl = createInterface({ input: io.stdin, output: io.stdout, terminal: false });
  io.stdout.write(prompt);
  const iterator = rl[Symbol.asyncIterator]();
  const next = await iterator.next();
  rl.close();
  return next.done ? null : next.value;
}

function processIo(): Io {
  return { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, cwd: process.cwd() };
}
