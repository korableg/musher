/** The commands that only read (status, flows, nodes, doctor), discard and prune, as lines of text. */

import type { Settings } from '../config/settings.ts';
import type { RunEnding } from '../core/events.ts';
import { logStamp } from '../core/log_line.ts';
import type { Engine } from '../engine/api.ts';
import type { DoctorOptions } from '../engine/doctor.ts';
import type { ErrorGroup, ErrorReport } from '../engine/error_history.ts';
import type { PruneReport } from '../engine/maintenance.ts';
import type { RunDetail, RunInfo } from '../engine/runs.ts';
import type { RunStatus } from '../engine/store.ts';
import type { Described } from '../scenario/visit.ts';
import { padded, paint, rule, width, type Style } from './ansi.ts';
import { bytes, fields, home, STATE_WORDS } from './text.ts';

/**
 * Every run, the latest first: a numbered table — where each stands in words (`ждёт ответа · approve`, `упал · write`,
 * `готово`; painted by its state), a dry run marked there (`· dry-run`); the scenario column only when the runs are
 * of several scenarios.
 */
export function runsTable(runs: readonly RunInfo[]): string[] {
  const several = new Set(runs.map((r) => r.scenario)).size > 1;
  const rows = runs.map((r, i) => [
    String(i + 1),
    r.id,
    r.key ?? '—',
    standing(r),
    local(r.updated),
    ...(several ? [r.scenario === null ? '—' : home(r.scenario)] : []),
  ]);
  return table(['#', 'прогон', 'ключ', 'где', 'обновлён', ...(several ? ['сценарий'] : [])], rows);
}

/**
 * One run (by id or key): its summary with more of the run in the same block — a dry run's mode, its scenario, the
 * process driving it, its error and the form it waits on.
 */
export function runStatus(engine: Engine, detail: RunDetail, columns: number): string[] {
  const owner = engine.owner({ id: detail.id });
  const lines = summary(detail, columns, {
    ...(detail.dry_run === true ? { режим: 'dry-run' } : {}),
    ...(detail.scenario !== null ? { сценарий: home(detail.scenario) } : {}),
    ...(owner !== null ? { владелец: `pid ${owner.pid} (${owner.host})` } : {}),
    ...(detail.error ? { ошибка: detail.error } : {}),
    ...(detail.waiting ? { ждёт: detail.waiting.title } : {}),
  });
  return [...lines, ...historyLines(detail.errors ?? [], columns)];
}

const ERROR_STATE: Record<ErrorGroup['state'], string> = {
  unresolved: 'не устранена',
  recovered: 'шаг завершён',
  skipped: 'шаг пропущен',
};

function cell(text: string): string {
  return Bun.stripANSI(text).replace(/\s+/g, ' ').trim();
}

function stamp(ts: string): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? cell(ts) : logStamp(d);
}

export function errorLines(reports: ErrorReport[]): string[] {
  const rows = reports.flatMap(({ id, key, errors }) =>
    errors.map((group) => [
      id,
      cell(key ?? '—'),
      cell(group.node ?? '—'),
      group.category,
      String(group.attempts.length),
      ERROR_STATE[group.state],
      cell(group.error).slice(0, 180),
    ]),
  );
  const lines = rows.length
    ? table(['прогон', 'ключ', 'узел', 'категория', 'сбоев', 'состояние', 'причина'], rows)
    : ['Ошибок нет.'];
  for (const { id, outcomes } of reports) {
    if (!outcomes?.length) continue;
    lines.push('', `Результаты сценария · ${id}`);
    for (const { node, ts, outcome, skipped } of outcomes) {
      lines.push(`  ${stamp(ts)}  ${cell(node ?? '—')}  ${cell(outcome)}${skipped ? ' (пропущен)' : ''}`);
    }
  }
  return lines;
}

function historyLines(errors: ErrorGroup[], columns: number): string[] {
  if (!errors.length) return [];
  const lines = [rule('история ошибок', columns)];
  let unresolved = 0;
  let recovered = 0;
  let skipped = 0;
  for (const { node, category, error, attempts, finished_at, state } of errors) {
    lines.push(`  ${cell(node ?? '—')} · ${category} · ${cell(error)}`);
    for (const { ts, kind, details, resumed_at } of attempts) {
      const provider = details ? ` · ${cell(details.provider)} · ${cell(details.phase)}` : '';
      lines.push(`    ${stamp(ts)}  ${kind === 'failed' ? 'сбой' : 'автоповтор'}${provider}`);
      if (resumed_at) lines.push(`    ${stamp(resumed_at)}  resume`);
    }
    if (finished_at) lines.push(`    ${stamp(finished_at)}  ${ERROR_STATE[state]}`);
    if (state === 'unresolved') unresolved += attempts.length;
    else if (state === 'skipped') skipped += attempts.length;
    else recovered += attempts.length;
  }
  lines.push(
    `  Сбоев ${unresolved + recovered + skipped} · устранено ${recovered} · пропущено ${skipped} · осталось ${unresolved}`,
  );
  return lines;
}

/** What `prune` removed (or, `dryRun`, would): the runs with their key, ending and age, the checkpoints, the file's size. */
export function pruneLines(report: PruneReport, dryRun: boolean, now: Date): string[] {
  const lines = [
    report.runs.length
      ? `${dryRun ? 'Будут удалены' : 'Удалены'} прогоны (${report.runs.length}):`
      : 'Законченных прогонов старше срока нет.',
  ];
  if (report.runs.length)
    lines.push(
      ...table(
        ['прогон', 'ключ', 'чем кончился', 'не менялся'],
        report.runs.map((r) => [r.id, r.key ?? '—', ended(r.ending), age(r.updated, now)]),
      ).map((line) => `  ${line}`),
    );
  return [...lines, ...storeLines(report, dryRun)];
}

/** What `prune` did to the store itself: the checkpoints cut, the file's size before and after, a skipped VACUUM. */
export function storeLines(report: PruneReport, dryRun: boolean): string[] {
  const lines = [`${dryRun ? 'Будут срезаны' : 'Срезаны'} старые контрольные точки: ${report.checkpoints}`];
  if (report.before !== null && report.after !== null)
    lines.push(
      `База: ${bytes(report.before)} → ${bytes(report.after)}${dryRun ? ' (dry run: ничего не изменено)' : ''}`,
    );
  if (report.vacuum !== null)
    lines.push(paint(`VACUUM пропущен: ${report.vacuum} — место вернёт следующий prune`, 'yellow'));
  return lines;
}

/** A worktree as `discard` takes it: its directory, the run's branch, the branch it was switched to (null: none). */
export interface DoomedWorktree {
  workdir: string;
  branch: string;
  switched: string | null;
}

/** A run `prune --all` discards: the run and the worktrees (with their branches) that go with it. */
export interface Doomed {
  run: RunInfo;
  worktrees: readonly DoomedWorktree[];
}

/** One worktree `discard` removes, with its branch — and the one it was switched to, which goes too. */
export function worktreeLine(tree: DoomedWorktree): string {
  const switched = tree.switched === null ? '' : `, переключён на ${paint(tree.switched, 'bold')} (удалится и она)`;
  return `${paint(tree.workdir, 'bold')} на ветке ${paint(tree.branch, 'bold')}${switched}`;
}

/**
 * What `prune --all` removes (or, `dryRun`, would): every run as `musher status` lists them, their worktrees and
 * branches, and the runs it leaves because another live process drives them.
 */
export function pruneAllLines(
  doomed: readonly Doomed[],
  busy: readonly { id: string; pid: number }[],
  dryRun: boolean,
): string[] {
  const lines = doomed.length
    ? [
        `${dryRun ? 'Будут удалены' : 'Удаляются'} все прогоны (${doomed.length}), законченные и нет:`,
        ...runsTable(doomed.map((d) => d.run)).map((line) => `  ${line}`),
      ]
    : ['Прогонов нет.'];
  const trees = doomed.flatMap((d) => d.worktrees);
  if (trees.length)
    lines.push(
      'С ними — их worktree и ветки (коммиты, которых нет на remote, пропадут):',
      ...trees.map((t) => `  ${worktreeLine(t)}`),
    );
  if (busy.length)
    lines.push(paint('Остаются — их ведёт другой процесс:', 'yellow'), ...busy.map((b) => `  ${b.id} (pid ${b.pid})`));
  return lines;
}

/** How long ago: `3 д 4 ч`, `5 ч`. */
function age(iso: string, now: Date): string {
  const hours = Math.floor((now.getTime() - new Date(iso).getTime()) / 3_600_000);
  if (Number.isNaN(hours)) return iso;
  const days = Math.floor(hours / 24);
  return days ? `${days} д ${hours % 24} ч` : `${hours} ч`;
}

/** Every flow's routes: per node, where its outcomes lead — the lines the scenario words, joined. */
export function flowsLines(described: Described): string[] {
  const lines: string[] = [];
  for (const [name, flow] of Object.entries(described.flows)) {
    lines.push(paint(`${name}${name === described.default ? ' (default)' : ''}`, 'bold'), `  start: ${flow.start}`);
    for (const node of flow.nodes) lines.push(`  ${paint(node.id, 'cyan')}: ${node.routes.join(' · ')}`);
  }
  return lines;
}

/** The nodes of the flows: id, label, the flows they are in. */
export function nodesLines(described: Described): string[] {
  const seen = new Map<string, { label: string; flows: string[] }>();
  for (const [name, flow] of Object.entries(described.flows)) {
    for (const node of flow.nodes) {
      const entry = seen.get(node.id) ?? { label: node.label ?? '', flows: [] };
      entry.flows.push(name);
      seen.set(node.id, entry);
    }
  }
  return table(
    ['узел', 'метка', 'графы'],
    [...seen].map(([id, n]) => [id, n.label || '—', n.flows.join(', ')]),
  );
}

/** A line per described flow, then the supervisor files validated when loading musher.yaml. */
function scenarioLines(settings: Settings, flows: readonly string[]): string[] {
  const lines = flows.map((name) => `${paint('✓', 'green')} ${cell(name)}`);
  const supervisor = settings.config.supervisor;
  if (supervisor !== null)
    lines.push(
      `${paint('✓', 'green')} supervisor: ${home(supervisor.path)}, ${supervisor.prompt ?? 'встроенный промпт'}`,
    );
  return lines;
}

/** `doctor --scenario` prints just the flows and supervisor. Full diagnostics also report the environment. */
export async function doctorLines(
  settings: Settings,
  opts: DoctorOptions = {},
): Promise<{ lines: string[]; ok: boolean }> {
  const { doctor } = await import('../engine/doctor.ts'); // the runtime's modules only for this command
  const checks = await doctor(settings, opts);
  const widest = Math.max(0, ...checks.map((c) => c.check.length));
  const lines = checks.flatMap((c) => {
    const flows = c.flows ? scenarioLines(settings, c.flows) : [];
    if (opts.scenarioOnly && c.flows) return flows;
    const mark = !c.ok
      ? paint('✗', 'red')
      : c.checked === false
        ? paint('·', 'dim')
        : c.warning
          ? paint('!', 'yellow')
          : paint('✓', 'green');
    const detail = c.ok ? c.detail : paint(c.detail, 'red');
    return [`${mark} ${c.check.padEnd(widest)}  ${detail}`, ...flows];
  });
  return { lines, ok: checks.every((c) => c.ok) };
}

function table(head: string[], rows: string[][]): string[] {
  const widths = head.map((h, i) => Math.max(width(h), ...rows.map((r) => width(r[i] ?? ''))));
  const line = (cells: string[]) =>
    cells.map((c, i) => (i === cells.length - 1 ? c : padded(c, widths[i] ?? 0))).join('  ');
  return [paint(line(head), 'bold'), ...rows.map(line)];
}

/** `YYYY-MM-DD HH:MM` in the local time (the log's stamp without its seconds). */
function local(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : logStamp(d).slice(0, 16);
}

/** How a done run is over: `готово`, or `остановлен на <node>` (the developer stopped it there). */
function ended(ending: RunEnding | null): string {
  return ending?.result === 'stopped' ? `${STATE_WORDS.stopped} на ${ending.node}` : STATE_WORDS.done;
}

/**
 * An unfinished run's state in words: `STATE_WORDS` (the terminal says them too), and `идёт` for a run at work — the
 * list's own (the title names the node instead).
 */
const STATES: Record<Exclude<RunStatus, 'done'>, string> = {
  running: 'идёт',
  waiting: STATE_WORDS.waiting,
  failed: STATE_WORDS.failed,
  interrupted: STATE_WORDS.interrupted,
};

/** The colour of a run's place in the list by its state (none: as it is). */
const STATE_STYLES: Partial<Record<RunStatus, Style>> = { waiting: 'yellow', failed: 'red', done: 'dim' };

/** Where a listed run stands (`ждёт ответа · approve`, `готово`), painted by its state; ` · dry-run` for a dry run. */
function standing(run: RunInfo): string {
  const where = run.status === 'done' ? ended(run.ending) : `${STATES[run.status]} · ${run.node ?? '—'}`;
  const style = STATE_STYLES[run.status];
  const shown = style === undefined ? where : paint(where, style);
  return run.dry_run === true ? `${shown} · dry-run` : shown;
}

/**
 * Name → value lines, never cut: links and paths stay whole (and clickable) at any width — the run (`прогон`, `ключ`,
 * where it stands: `где`, then `more` of it) as one block, then the run's summary table a row at a time: its first
 * cell as the heading, the others under their columns' names, in the columns' order.
 */
export function summary(detail: RunDetail, columns: number, more: Readonly<Record<string, string>> = {}): string[] {
  const where =
    detail.status === 'done'
      ? ended(detail.ending)
      : detail.status === 'failed'
        ? `${STATE_WORDS.failed} на ${detail.node ?? '—'}`
        : `стоит на ${detail.node ?? '—'}`;
  const run: Record<string, string> = {
    прогон: detail.id,
    ...(detail.key && detail.key !== detail.id ? { ключ: detail.key } : {}),
    где: where,
    ...more,
  };
  const lines = [rule('итог', columns), ...fields(run, '  ')];
  const table = detail.summary;
  if (table === null || !table.columns.length) return lines;
  const [, ...rest] = table.columns;
  for (const [first, ...cells] of table.rows) {
    lines.push(
      paint(`  ${first || '—'}`, 'bold'),
      ...fields(Object.fromEntries(rest.map((column, i) => [column, cells[i] || '—'])), '    '),
    );
  }
  return lines;
}
