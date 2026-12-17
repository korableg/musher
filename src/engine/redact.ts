/**
 * Secrets kept out of what musher shows and passes on: the agents' tool calls, their text, the commands. The known
 * values (the sandbox's secrets) are replaced wherever they appear; a few shapes catch the ones musher doesn't
 * know (`mysql -p…`, `--password=…`, auth headers). It only cleans the output: an agent that typed a secret saw it.
 */

import type { FlowEvent } from '../core/events.ts';
import type { JournalBody } from './store.ts';

export const MASK = '•••';

const MIN_SECRET = 8; // shorter values (`1`, `true`, a port) would mask ordinary text

const SHAPES: readonly [RegExp, string][] = [
  [/(--password[= ])(?:'[^']*'|"[^"]*"|\S+)/g, `$1${MASK}`],
  [/(\b[A-Z0-9_]*(?:PASSWORD|PASSWD|PWD|SECRET|TOKEN)=)(?:'[^']*'|"[^"]*"|[^\s;&|]+)/g, `$1${MASK}`],
  [/(X-Vault-Token:\s*)[^\s'"]+/gi, `$1${MASK}`],
  [/(Authorization:\s*(?:Bearer|Basic)\s+)[^\s'"]+/gi, `$1${MASK}`],
];

/** `-p<password>` of the MySQL client (`-p'…'`, `-pX`; not `-p$VAR`), on a line that runs it: `-p8080:80` is a port. */
const MYSQL = /\b(?:mysql|mariadb)\b/;
const MYSQL_PASSWORD = /(\s-p)(?:'[^']*'|"[^"]*"|(?![$\s])\S+)/g;

export class Redactor {
  private readonly values: string[];
  private readonly streams = new Map<string, string>();

  constructor(values: Iterable<string> = []) {
    // the longest first: a secret that contains another is masked whole
    this.values = [...new Set([...values].filter((v) => v.length >= MIN_SECRET))].sort((a, b) => b.length - a.length);
  }

  add(values: Iterable<string>): void {
    this.values.push(...[...values].filter((value) => value.length > 0 && !this.values.includes(value)));
    this.values.sort((a, b) => b.length - a.length);
  }

  /** Replay data keeps its original type and bytes. Inspect string values and dynamic field names directly,
   * without matching a credential against the JSON syntax added by the store. */
  assertSafe(value: unknown): void {
    if (!this.values.length) return;
    const contains = (data: unknown): boolean => {
      if (typeof data === 'string') return this.values.some((secret) => data.includes(secret));
      if (data instanceof Uint8Array) {
        const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        // Scenario checkpoints are opaque bytes. JSON checkpoints are common; match the original strings
        // (including escaped characters) without treating JSON punctuation or numeric counters as credentials.
        const needsJson = this.values.some((secret) => secret.length < MIN_SECRET || /["\\\u0000-\u001f]/.test(secret));
        if (needsJson && (bytes[0] === 123 || bytes[0] === 91)) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(bytes.toString('utf8'));
          } catch {
            return this.values.some((secret) => bytes.includes(secret));
          }
          return contains(parsed);
        }
        return this.values.some((secret) => bytes.includes(secret));
      }
      if (Array.isArray(data)) return data.some(contains);
      return (
        data !== null &&
        typeof data === 'object' &&
        Object.entries(data).some(([key, item]) => contains(key) || contains(item))
      );
    };
    if (contains(value)) throw new Error('run data contains a registered credential and cannot be saved');
  }

  /** Redact arbitrary JSON for display, including user-defined object keys. */
  display(value: unknown): unknown {
    if (typeof value === 'string') return this.text(value);
    if (Array.isArray(value)) return value.map((item) => this.display(item));
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.text(key), this.display(item)]));
  }

  text(text: string): string {
    let out = text;
    for (const value of this.values) out = cutTail(out.split(value).join(MASK), value);
    for (const [shape, by] of SHAPES) out = out.replace(shape, by);
    return out
      .split('\n')
      .map((line) => (MYSQL.test(line) ? line.replace(MYSQL_PASSWORD, `$1${MASK}`) : line))
      .join('\n');
  }

  /** The event with its texts cleaned, nested ones too (a form's blocks): a copy of the same class, or the event itself
   * when nothing changed. */
  event<E extends FlowEvent>(event: E): E {
    if (event.kind === 'agent_finished' || event.kind === 'agent_started') {
      this.streams.delete(`${event.agent}:agent_text`);
      this.streams.delete(`${event.agent}:agent_thinking`);
    }
    const changes: Record<string, unknown> = {};
    if (event.kind === 'agent_text' || event.kind === 'agent_thinking') {
      const key = `${event.agent}:${event.kind}`;
      const text = this.stream(event.text, key);
      if (text !== event.text) changes.text = text;
    }
    for (const [key, value] of Object.entries(event)) {
      if (key === 'text' && (event.kind === 'agent_text' || event.kind === 'agent_thinking')) continue;
      const clean = this.deep(value);
      if (clean !== value) changes[key] = clean;
    }
    if (!Object.keys(changes).length) return event;
    return Object.assign(Object.create(Object.getPrototypeOf(event) as object) as E, event, changes);
  }

  private stream(text: string, key: string): string {
    let rest = this.streams.get(key) ?? '';
    this.streams.delete(key);
    let skip = 0;
    while (skip < text.length && skip < rest.length && text[skip] === rest[skip]) skip++;
    if (skip > 0) {
      text = text.slice(skip);
      rest = rest.slice(skip);
      if (!text && rest) this.streams.set(key, rest);
    }
    for (const value of this.values) text = text.split(value).join(MASK);
    const clean = this.text(text);
    // A token may arrive one character at a time. Mask a possible prefix now and consume its continuation.
    for (const value of this.values) {
      for (let length = Math.min(text.length, value.length - 1); length > 0; length--) {
        if (!text.endsWith(value.slice(0, length))) continue;
        this.streams.set(key, value.slice(length));
        return this.text(text.slice(0, text.length - length)) + MASK;
      }
    }
    return clean;
  }

  journal(body: JournalBody): JournalBody {
    // Keep the journal schema and its discriminants even for a short credential matching a field name.
    const clean = this.deep(body) as JournalBody;
    if (body.kind === 'agent') return { ...(clean as typeof body), kind: 'agent', answer: this.display(body.answer) };
    if (body.kind === 'form')
      return { ...(clean as typeof body), kind: 'form', values: this.display(body.values) as typeof body.values };
    if (body.kind === 'say') return { ...(clean as typeof body), kind: 'say', level: body.level };
    if (body.kind === 'resumed') return { kind: 'resumed', from: body.from };
    if (body.kind === 'failed' && body.category)
      return { ...(clean as typeof body), kind: 'failed', category: body.category };
    if (body.kind === 'checkpoint') return { ...(clean as typeof body), kind: 'checkpoint', status: body.status };
    return { ...clean, kind: body.kind } as JournalBody;
  }

  /** Strings, arrays and plain objects cleaned; the same value back when nothing changed. */
  private deep(value: unknown): unknown {
    if (typeof value === 'string') return this.text(value);
    if (Array.isArray(value)) {
      const items = value.map((item) => this.deep(item));
      return items.some((item, i) => item !== value[i]) ? items : value;
    }
    if (value === null || typeof value !== 'object') return value;
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const entries = Object.entries(value).map(([key, item]) => [key, this.deep(item)] as const);
    return entries.some(([key, item]) => item !== (value as Record<string, unknown>)[key])
      ? Object.fromEntries(entries)
      : value;
  }
}

/** A text cut short (a tool call shown up to its first 160 characters) can end in the head of a secret: masked too. */
function cutTail(text: string, value: string): string {
  for (let length = value.length - 1; length >= MIN_SECRET; length--) {
    if (text.endsWith(value.slice(0, length))) return text.slice(0, text.length - length) + MASK;
  }
  return text;
}
