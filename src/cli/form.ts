/**
 * The one dialog every form gets — what the node shows, its questions, its choices, its fields — over a small `FormIO`
 * (the Ink prompt, stdin, a script in tests). It returns the `Answer` the engine's `resume` takes.
 *
 * The form says what is decided, the terminal decides how it is asked (`entries`):
 * - every choice gets a key (`hotkeys`: the first free letter of its name, else of its label; stable for the form) and
 *   the expected one (`default`) Enter too; typed text that is no key goes to the one choice taking a comment — with
 *   several, the choice is picked first and its comment asked after (a required one not empty: else back to the
 *   choices); a danger choice is confirmed first;
 * - a multiline field with a default and no `after` is an edit: the editor on its text, then back to the choices;
 *   with `after`, the editor opens once the choice is taken; without a default it is typed;
 * - a collapsed block is listed by its title and shown on its key, framed under its title.
 * In the terminal (`select`) the entries are a list in their order, a row each (`SelectRow`): the comment's choice in
 * its place, its row opening the own answer's editor (labelled with the choice); a danger choice red, the entries that
 * are no decisions (edit, view) dim. The developer's answers are echoed into the log (`echo`). The form's content has
 * one heading: its title on the first block's frame when that block has none or the same, else a rule of its own over
 * the blocks.
 */

import {
  applies,
  type Answer,
  type Block,
  type Choice,
  type Field,
  type FormRequest,
  type Level,
  type Question,
  type QuestionAnswer,
} from '../flow/form.ts';
import { paint, rule, type Style } from './ansi.ts';
import { framed, markdownLines, panel, type Section } from './text.ts';

export interface FormIO {
  /** Lines into the log, above the prompt. */
  print(lines: readonly string[]): void;
  /** One line; `initial` is typed in already, to edit or take. */
  line(prompt: string, initial?: string): Promise<string>;
  /**
   * Several lines, typed or pasted. When cancellable, empty text returns to the choices (Esc also cancels).
   * Otherwise asked again while empty. End of input must throw, not return "".
   */
  multiline(label: string, cancellable?: boolean): Promise<string>;
  confirm(prompt: string, initial: boolean): Promise<boolean>;
  /** One of the options picked from a list, or the developer's own text (`other`). The terminal's: a script has none. */
  select?(list: SelectRequest): Promise<Picked>;
  /** The text in the editor of musher.yaml (else $VISUAL / $EDITOR); null when it couldn't be edited. */
  edit(text: string): Promise<string | null>;
  readonly columns: number;
}

/** An option of the list, as its row shows it and what Enter on it does. */
export interface SelectRow {
  label: string;
  tone?: 'danger' | 'action'; // red; dim — an option that decides nothing (a text to edit, a block to read)
  opens?: true; // the row opens the own answer instead of picking (labelled with it; a paste too): `{text}`
}

export interface SelectRequest {
  options: readonly SelectRow[]; // a numbered row each, in order
  initial: number; // the cursor's first row
  other: string | null; // the own answer's row after the options, unnumbered (a paste opens it too); null: none
  header?: readonly string[]; // the question, shown with the list, not in the log
  mark?: string | null; // after the initial row; default `← рекомендую`, null: none
}

export type Picked = { index: number } | { text: string };

/** The indent of a list's rows and of what goes with them: a question's why, its answer, the own answer, the keys. */
export const LIST_INDENT = '      ';

const UNTITLED = 'текст'; // a block without a title, as the dialog names it

const COLORS: Record<Level, Style> = { info: 'cyan', warning: 'yellow', danger: 'red' };

/** The developer's answer as the log keeps it, under what was asked: `  → text`, the arrow bold cyan. */
export function echo(text: string, indent = '  '): string {
  return `${indent}${paint('→', 'bold', 'cyan')} ${text}`;
}

/** What the developer can do at the form's choices: take a choice, edit a field's text, read a collapsed block. */
type Entry =
  | { kind: 'choice'; key: string; label: string; choice: Choice }
  | { kind: 'edit'; key: string; label: string; field: Field }
  | { kind: 'view'; key: string; label: string; block: Block };

/** An entry picked, with the text typed for it (null: none typed). */
interface Pick {
  entry: Entry;
  comment: string | null;
}

export async function answerForm(form: FormRequest, io: FormIO): Promise<Answer> {
  const choosing = form.choices.length > 0;
  const shown = choosing ? form.blocks.filter((b) => !b.collapsed) : form.blocks; // no choices: nothing to show on
  io.print(heading(form.title, shown.map(blockSection), io.columns));
  const answers: QuestionAnswer[] = [];
  for (const [i, question] of form.questions.entries())
    answers.push(await askQuestion(io, question, i + 1, form.questions.length));
  if (!choosing) {
    const values = (await fields(io, form, null, {})) ?? {};
    if (!form.questions.length) return { answers, values };
    const comment = (await io.line('Замечания (Enter — нет)')).trim();
    return { answers, comment: comment || null, values };
  }
  return choose(io, form, answers);
}

/**
 * The form's title and its blocks shown, under one heading: the first block's frame takes the title when that block
 * has none or the same one; else (no blocks, a title of its own) the title is a rule over them.
 */
function heading(title: string, sections: readonly Section[], columns: number): string[] {
  const [first, ...rest] = sections;
  if (first === undefined || (first.title !== null && first.title !== title))
    return [rule(title, columns), ...panel(sections, columns)];
  return panel([{ ...first, title: title || null }, ...rest], columns);
}

/** A multiline field with text to edit, asked before the choice: an edit entry of the form's choices. */
function editable(field: Field): boolean {
  return field.type === 'multiline' && field.default !== null && !field.after.length;
}

/**
 * The form's choice and what goes with it: in the terminal, a list like a question's (the cursor on the default, the
 * comment's choice in its place, its row opening the own answer); else typed — Enter, a key, a choice's name or any
 * text.
 */
async function choose(io: FormIO, form: FormRequest, answers: QuestionAnswer[]): Promise<Answer> {
  const entries = entriesOf(form);
  const fallback = entries.find((e) => e.kind === 'choice' && e.choice.name === form.default) ?? null;
  const commenting = entries.filter((e) => e.kind === 'choice' && e.choice.comment !== 'none');
  const textual = commenting.length === 1 ? (commenting[0] ?? null) : null; // typed text goes to it
  const edited: Record<string, string> = {};
  for (;;) {
    const picked = io.select
      ? await listed(io, io.select.bind(io), form, entries, fallback, textual)
      : await typed(io, entries, fallback, textual, commenting.length > 1);
    if (picked === null) continue;
    const { entry } = picked;
    if (entry.kind === 'view') {
      io.print(framed(entry.block.title ?? UNTITLED, blockSection(entry.block).body, 'magenta', io.columns));
      continue;
    }
    if (entry.kind === 'edit') {
      await edit(io, entry.field, edited);
      continue;
    }
    const { choice } = entry;
    if (choice.level === 'danger' && !(await io.confirm(`${choice.label}?`, false))) continue;
    const comment = picked.comment ?? (await commentOf(io, choice));
    if (comment === undefined) continue;
    const values = await fields(io, form, choice.name, edited);
    if (values === null) continue;
    return { choice: choice.name, comment, answers, values };
  }
}

/** The form's entries in order — its choices, its fields to edit, its collapsed blocks — each with its key. */
function entriesOf(form: FormRequest): Entry[] {
  const fields = form.fields.filter(editable);
  const blocks = form.blocks.filter((b) => b.collapsed);
  const keys = hotkeys([
    ...form.choices.map((c) => [c.name, c.label]),
    ...fields.map((f) => [f.name, f.label]),
    ...blocks.map((b) => [b.title ?? '']),
  ]);
  let k = 0;
  const key = () => keys[k++] ?? '';
  return [
    ...form.choices.map((choice): Entry => ({ kind: 'choice', key: key(), label: choice.label, choice })),
    ...fields.map((field): Entry => ({ kind: 'edit', key: key(), label: `править: ${field.label}`, field })),
    ...blocks.map((block): Entry => ({
      kind: 'view',
      key: key(),
      label: `показать: ${block.title ?? UNTITLED}`,
      block,
    })),
  ];
}

const LETTERS = /[a-zа-яё]/u;
const SPARE = 'abcdefghijklmnopqrstuvwxyz123456789'.split('');

/**
 * A key per entry, from its words in order (a name, then a label): the first letter of them no entry before took;
 * none free — the first spare letter, then digit; past those, "".
 */
function hotkeys(words: readonly (readonly string[])[]): string[] {
  const taken = new Set<string>();
  return words.map((own) => {
    const letters = Array.from(own.join('').toLowerCase()).filter((c) => LETTERS.test(c));
    const key = [...letters, ...SPARE].find((c) => !taken.has(c)) ?? '';
    if (key) taken.add(key);
    return key;
  });
}

/** An entry as a row of the list: a danger choice red, an edit or a block dim; `opens` — the own answer's row. */
function rowOf(entry: Entry, opens: boolean): SelectRow {
  const row: SelectRow = { label: entry.label };
  if (entry.kind !== 'choice') row.tone = 'action';
  else if (entry.choice.level === 'danger') row.tone = 'danger';
  if (opens) row.opens = true;
  return row;
}

async function listed(
  io: FormIO,
  select: NonNullable<FormIO['select']>,
  form: FormRequest,
  entries: readonly Entry[],
  fallback: Entry | null,
  textual: Entry | null,
): Promise<Pick | null> {
  const picked = await select({
    options: entries.map((e) => rowOf(e, e === textual)),
    initial: Math.max(fallback ? entries.indexOf(fallback) : 0, 0),
    other: null,
    header: [paint(form.title, 'bold')],
    mark: null,
  });
  if ('text' in picked) {
    const text = picked.text.trim();
    io.print([echo(`${textual?.label ?? ''}: ${text}`)]);
    return textual && { entry: textual, comment: text };
  }
  const entry = entries[picked.index] ?? null;
  io.print([echo(entry?.label ?? '')]);
  return entry && { entry, comment: null };
}

async function typed(
  io: FormIO,
  entries: readonly Entry[],
  fallback: Entry | null,
  textual: Entry | null,
  several: boolean,
): Promise<Pick | null> {
  const raw = (await io.line(paint(hint(entries, fallback, textual), 'bold'))).trim();
  const entry = raw
    ? (entries.find((e) => e.key === raw.toLowerCase()) ??
      entries.find((e) => e.kind === 'choice' && e.choice.name === raw))
    : fallback;
  if (entry) return { entry, comment: null };
  if (raw && textual) return { entry: textual, comment: raw };
  io.print([
    paint(raw && several ? 'Сначала выбери вариант клавишей — текст спрошу после.' : 'Нет такого варианта.', 'yellow'),
  ]);
  return null;
}

/** `Enter, key — default · key — label · текст — label`, as one line under the blocks. */
function hint(entries: readonly Entry[], fallback: Entry | null, textual: Entry | null): string {
  const parts = entries.filter((e) => e.key).map((e) => `${e === fallback ? `Enter, ${e.key}` : e.key} — ${e.label}`);
  if (textual) parts.push(`текст — ${textual.label}`);
  return parts.join(' · ');
}

/** The comment a choice takes when none was typed with it: null — none; undefined — a required one not given. */
async function commentOf(io: FormIO, choice: Choice): Promise<string | null | undefined> {
  if (choice.comment === 'none') return null;
  const required = choice.comment === 'required';
  const text = (
    await io.line(`${choice.label} — комментарий${required ? ' (пусто — назад)' : ' (Enter — нет)'}`)
  ).trim();
  if (text) return text;
  if (!required) return null;
  io.print([paint('Без комментария этот вариант не выбрать.', 'yellow')]);
  return undefined;
}

/** A field's text in the editor, kept in `edited` when it changed. */
async function edit(io: FormIO, field: Field, edited: Record<string, string>): Promise<void> {
  const before = edited[field.name] ?? field.default ?? '';
  const text = await io.edit(before);
  if (!text?.trim() || text.trim() === before.trim()) {
    io.print([paint('Без изменений.', 'dim')]);
    return;
  }
  edited[field.name] = text.trim();
  io.print(framed('Новый текст', text.trim().split('\n'), 'blue', io.columns));
}

/** The fields that apply to the choice (null: a form without choices), the edited ones as they were edited. */
async function fields(
  io: FormIO,
  form: FormRequest,
  choice: string | null,
  edited: Readonly<Record<string, string>>,
): Promise<Record<string, string | boolean> | null> {
  const values: Record<string, string | boolean> = {};
  for (const field of form.fields) {
    if (!applies(field, choice)) continue;
    const before = edited[field.name];
    if (choice !== null && editable(field)) {
      if (before !== undefined) values[field.name] = before;
    } else if (field.type === 'confirm') {
      values[field.name] = await io.confirm(field.label, field.default === 'true');
    } else if (field.type === 'multiline' && field.default !== null) {
      const text = (await io.edit(field.default))?.trim();
      values[field.name] = text || field.default;
    } else if (field.type === 'multiline') {
      const text = await required(io, field.label, choice !== null && field.after.length > 0);
      if (text === null) return null;
      values[field.name] = text;
    } else {
      values[field.name] = (await io.line(field.label, field.default ?? '')).trim();
    }
  }
  return values;
}

async function required(io: FormIO, label: string, cancellable: boolean): Promise<string | null> {
  for (;;) {
    const hint = cancellable ? `${label} (пусто — назад)` : label;
    const text = (await io.multiline(paint(hint, 'bold'), cancellable)).trim();
    if (text) return text;
    if (cancellable) return null;
    io.print([paint('Пусто — введи текст.', 'yellow')]);
  }
}

async function askQuestion(io: FormIO, q: Question, n: number, total: number): Promise<QuestionAnswer> {
  const select = q.options.length ? io.select?.bind(io) : undefined;
  const head = [
    `${paint(`${n}/${total}  `, 'bold', 'cyan')}${paint(q.question, 'bold')}`,
    ...(q.why ? [paint(`${LIST_INDENT}${q.why}`, 'dim')] : []),
  ];
  if (select) {
    // the question with its options at the bottom (the list's own line has the keys); the log gets it with the answer
    const options = q.options.map((label): SelectRow => ({ label }));
    const picked = await select({ options, initial: q.recommended, other: 'свой ответ', header: head });
    const answer: QuestionAnswer = 'text' in picked ? { text: picked.text.trim() } : { option: picked.index };
    io.print(['', ...head, echo('text' in answer ? answer.text : (q.options[answer.option] ?? ''), LIST_INDENT)]);
    return answer;
  }
  const lines =
    n === 1 ? [paint('Вопросы. Enter — рекомендация, номер — вариант, любой текст — свой ответ.', 'bold')] : [];
  lines.push('', ...head);
  q.options.forEach((option, i) =>
    lines.push(`${LIST_INDENT}${i + 1}) ${option}${i === q.recommended ? paint('  ← рекомендую', 'green') : ''}`),
  );
  io.print(lines);
  for (;;) {
    const raw = (await io.line(`${LIST_INDENT}ответ`)).trim();
    if (!raw && q.options.length) return { option: q.recommended };
    if (/^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= q.options.length) return { option: Number(raw) - 1 };
    if (raw) return { text: raw };
    io.print([paint('Пусто — введи ответ.', 'yellow')]);
  }
}

/** A block of the form as a section of the form's panel. */
function blockSection(block: Block): Section {
  const body = block.text ? (block.markdown ? markdownLines(block.text) : block.text.split('\n')) : [];
  return { title: block.title, body, color: COLORS[block.level] };
}
