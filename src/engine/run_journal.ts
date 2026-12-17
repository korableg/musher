/**
 * The run's journal as musher writes it and its supervisor reads it (the store keeps it: `journal`, `store.ts`). What
 * passed through musher — the request, each agent's prompt and answer, each command that ran, its exit code and its
 * output's tail, the forms' decisions, the remarks, what the scenario said, the checkpoints, a failure (an action that
 * couldn't be performed among them) — clipped as it is written (`clip`, the `*_MAX` caps), so a run's journal stays a
 * few hundred kilobytes.
 *
 * `journalText` is the supervisor's `journal` variable: at most `JOURNAL_BUDGET` characters, built by structure, no
 * model call — the request and every remark whole, the latest answer of each agent label (newest first while they fit
 * their share), then one line per entry (`journalLine`), the oldest dropped first.
 */

import { stringify } from 'yaml';
import type { JournalBody, JournalEntry } from './store.ts';

export const REQUEST_MAX = 16_000;
export const PROMPT_MAX = 16_000; // its head
const ANSWER_MAX = 64_000;
export const OUTPUT_TAIL = 2_000; // a command's output: its tail
export const TEXT_MAX = 4_000; // a remark, a say, an error, a form's comment

export const JOURNAL_BUDGET = 32_000;
const ANSWER_SHOWN = 16_000; // one answer in `journalText`
const ANSWERS_SHARE = 0.6; // of the budget, for the latest answers
export const LINE_MAX = 240;
const LOG_MIN = 2_000; // the log's least share, whatever the answers take

type Keep = 'head' | 'tail' | 'both';

/**
 * At most `max` characters of `text`: its head, its tail, or both (3/4 head, 1/4 tail), the cut marked where it is
 * (`…[N chars cut]…`, counted in `max`).
 */
export function clip(text: string, max: number, keep: Keep = 'head'): string {
  if (text.length <= max) return text;
  const room = Math.max(0, max - cutMark(text.length).length);
  const mark = cutMark(text.length - room);
  if (keep === 'head') return text.slice(0, room) + mark;
  if (keep === 'tail') return mark + tail(text, room);
  const head = Math.ceil((room * 3) / 4);
  return text.slice(0, head) + mark + tail(text, room - head);
}

function cutMark(cut: number): string {
  return `…[${cut} chars cut]…`;
}

function tail(text: string, n: number): string {
  return n > 0 ? text.slice(-n) : '';
}

/** An answer as the journal keeps it: a string clipped, a structure kept unless its YAML is too long (then the text). */
export function clippedAnswer(value: unknown): unknown {
  if (typeof value === 'string') return clip(value, ANSWER_MAX, 'both');
  if (value === undefined) return null;
  const text = answerText(value);
  return text.length <= ANSWER_MAX ? value : clip(text, ANSWER_MAX, 'both');
}

/** An answer as text: a string as it is, anything else as YAML. */
function answerText(value: unknown): string {
  return typeof value === 'string' ? value : stringify(value ?? null).trimEnd();
}

/** One line of the log for an entry, at most `LINE_MAX` characters. */
export function journalLine(entry: JournalEntry): string {
  const at = entry.node === null ? '' : `[${entry.node}] `;
  return clip(oneLine(lineOf(entry.body, at)), LINE_MAX);
}

function lineOf(body: JournalBody, at: string): string {
  switch (body.kind) {
    case 'start':
      return `run started (flow ${body.flow})`;
    case 'agent': {
      const text = answerText(body.answer);
      return `${at}${body.label} (${body.agent}): answered — ${firstLine(text)} (${text.length} chars)`;
    }
    case 'command': {
      const dry = body.canned ? ' (dry run)' : '';
      const failed = body.exit_code !== 0 ? ` — ${lastLine(body.output)}` : '';
      return `${at}$ ${body.command} → exit ${body.exit_code}${failed}${dry}`;
    }
    case 'form':
      return `${at}form «${body.title}»: ${body.choice ?? 'answered'}${body.comment ? ` — ${firstLine(body.comment)}` : ''}`;
    case 'remark':
      return `remark: ${body.text}`;
    case 'say':
      return `${body.level === 'info' ? '' : '! '}${at}${body.text}`;
    case 'checkpoint': {
      const how = `${body.skipped ? 'passed by' : 'finished'}${body.outcome ? `: ${body.outcome}` : ''}`;
      const where = body.next ?? (body.status === 'stopped' ? 'run stopped' : 'run done');
      return `${at}${how} → ${where}${body.key !== null ? ` (key ${body.key})` : ''}`;
    }
    case 'resumed':
      return `${at}resumed from ${body.from}`;
    case 'retry':
      return `${at}retry (${body.details.provider}): ${firstLine(body.details.reason)}`;
    case 'failed':
      return `${at}failed: ${firstLine(body.error)}`;
    default: // a kind this musher no longer writes (an older row): named, not read
      return `${at}${String((body as { kind: unknown }).kind)}`;
  }
}

const EXCERPT_MAX = 120; // a text's line within a log line, so what follows it stays in

function firstLine(text: string): string {
  return clip(
    text
      .split('\n')
      .find((line) => line.trim())
      ?.trim() ?? '',
    EXCERPT_MAX,
  );
}

function lastLine(text: string): string {
  return clip(
    text
      .split('\n')
      .findLast((line) => line.trim())
      ?.trim() ?? '',
    EXCERPT_MAX,
  );
}

function oneLine(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, ' ');
}

/** What the journal's reader is told of the run beside its entries. */
interface JournalHead {
  request: string;
  key: string | null;
}

/**
 * The journal as the supervisor reads it, at most `budget` characters (only the request and the remarks, always in,
 * may pass it): the request (and the key); every remark; the latest answer of each agent label, newest first while
 * they fit `ANSWERS_SHARE` of the budget (the rest named in a line), shown oldest first; then a line per entry, the
 * newest that fit, oldest first.
 */
export function journalText(head: JournalHead, entries: readonly JournalEntry[], budget = JOURNAL_BUDGET): string {
  const sections: string[] = [];
  const request = clip(head.request, REQUEST_MAX, 'both');
  sections.push(`Request: ${request || '—'}${head.key ? `\nKey: ${head.key}` : ''}`);
  const remarks = entries.flatMap((e) => (e.body.kind === 'remark' ? [e.body.text] : []));
  if (remarks.length)
    sections.push(`## Remarks (they hold for the rest of the run)\n\n${remarks.map((text) => `- ${text}`).join('\n')}`);
  const used = () => sections.join('\n\n').length + 2;
  const answers = latestAnswers(entries, Math.min(Math.floor(budget * ANSWERS_SHARE), budget - used() - LOG_MIN));
  if (answers) sections.push(answers);
  sections.push(log(entries, budget - used()));
  return sections.join('\n\n');
}

/** The latest answer of each label, newest first while they fit `room`, shown oldest first; "" when none. */
function latestAnswers(entries: readonly JournalEntry[], room: number): string {
  const latest = new Map<string, JournalEntry>();
  for (const entry of entries)
    if (entry.body.kind === 'agent') {
      latest.delete(entry.body.label); // re-inserted: the map's order is the answers' order
      latest.set(entry.body.label, entry);
    }
  const title = '## Latest answers';
  if (!latest.size || room <= title.length) return '';
  let left = room - title.length;
  const shown: { seq: number; block: string }[] = [];
  const notShown: string[] = [];
  for (const entry of [...latest.values()].reverse()) {
    const body = entry.body as Extract<JournalBody, { kind: 'agent' }>;
    const step = entry.node === null ? '' : `, step ${entry.node}`;
    const block = `### ${body.label} — ${body.agent}${step}\n\n${clip(answerText(body.answer), ANSWER_SHOWN, 'both')}`;
    if (block.length + 2 <= left) {
      shown.push({ seq: entry.seq, block });
      left -= block.length + 2;
    } else notShown.push(body.label);
  }
  const blocks = shown.sort((a, b) => a.seq - b.seq).map((s) => s.block);
  const more = notShown.length ? [`Not shown (no room): ${notShown.join(', ')}.`] : [];
  return [title, ...blocks, ...more].join('\n\n');
}

/** A line per entry: the newest that fit `room` (a line saying how many earlier ones don't), oldest first. */
function log(entries: readonly JournalEntry[], room: number): string {
  const title = '## Log';
  const earlier = (n: number) => `… ${n} earlier entries not shown`;
  let left = room - title.length - 3 - earlier(entries.length).length - 1;
  const lines: string[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const line = journalLine(entries[i] as JournalEntry);
    if (line.length + 1 > left) break;
    lines.push(line);
    left -= line.length + 1;
  }
  const dropped = entries.length - lines.length;
  lines.reverse();
  if (dropped) lines.unshift(earlier(dropped));
  if (!lines.length) lines.push('(nothing yet)');
  return `${title}\n\n${lines.join('\n')}`;
}
