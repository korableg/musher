import { stringify } from 'yaml';
import { journalLine } from '../engine/run_journal.ts';
import type { JournalBody, JournalEntry } from '../engine/store.ts';

type Redact = (text: string) => string;

function csvCell(value: string): string {
  const safe = /^(?:[\t\r\n]|\s*[=+@＝＋－＠-])/.test(value) ? "'" + value : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function journalCsv(entries: readonly JournalEntry[], redact: Redact): string {
  const rows = ['seq,timestamp,node,kind,summary,body_json'];
  for (const entry of entries) {
    const body = JSON.stringify(entry.body, (_key, value: unknown) =>
      typeof value === 'string' ? redact(value) : value,
    );
    const fields = [entry.ts, entry.node ?? '', entry.body.kind, journalLine(entry)].map((field) =>
      csvCell(redact(Bun.stripANSI(field))),
    );
    rows.push([entry.seq, ...fields, csvCell(body)].join(','));
  }
  return rows.join('\r\n') + '\r\n';
}

function literalBlock(text: string): string {
  let longest = 2;
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = '`'.repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

function journalDetail(body: JournalBody): string {
  switch (body.kind) {
    case 'start':
      return body.request;
    case 'agent':
      return typeof body.answer === 'string' ? body.answer : stringify(body.answer).trimEnd();
    case 'command':
      return body.output;
    case 'form':
      return [
        body.comment,
        ...(body.answers ?? []),
        body.values && Object.keys(body.values).length ? stringify(body.values).trimEnd() : '',
      ]
        .filter(Boolean)
        .join('\n\n');
    case 'remark':
    case 'say':
      return body.text;
    case 'failed':
      return body.error;
    case 'retry':
      return body.details.reason;
    default:
      return '';
  }
}

export function journalMarkdown(run: string, entries: readonly JournalEntry[], redact: Redact): string {
  const text = (value: string) => redact(Bun.stripANSI(value).replace(/\s+/g, ' ')).replace(/[!-\/:-@[-`{-~]/g, '\\$&');
  const sections = ['# Журнал исполнения', `**Прогон** ${text(run)} · **Записей** ${entries.length}`];
  if (!entries.length) sections.push('Журнал пуст.');
  let node: string | null | undefined;
  for (const entry of entries) {
    if (node !== entry.node) {
      node = entry.node;
      sections.push(node === null ? '## События прогона' : `## Шаг ${text(node)}`);
    }
    sections.push(`### №${entry.seq} · ${text(entry.ts)} · ${text(entry.body.kind)}`, text(journalLine(entry)));
    const detail = redact(Bun.stripANSI(journalDetail(entry.body))).trimEnd();
    if (detail) sections.push(literalBlock(detail));
  }
  return sections.join('\n\n') + '\n';
}
