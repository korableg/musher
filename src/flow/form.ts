/**
 * What the developer decides at a form and what they answer — the protocol's `AskCall` and `AskResult` as plain data
 * (`Form`, its shapes in `core/form.ts`, and `Decision` here). The form says what is decided (blocks to read,
 * questions, fields, choices, the expected choice), never how a client asks it; the run stops with the form's
 * `FormRequest`, `resume` brings the client's `Answer`, and `decide` checks it against the form and makes it the
 * `Decision`: the developer's raw input, every applicable field filled.
 */

import { z } from 'zod';
import type { Field, Form, FormRequest } from '../core/form.ts';

export type { Block, Choice, Comment, Field, FieldType, Form, FormRequest, Level, Question } from '../core/form.ts';

export function request(node: string, f: Form): FormRequest {
  return {
    node,
    title: f.title,
    blocks: f.blocks.filter((b) => b.text || b.title).map((b) => ({ ...b })),
    questions: f.questions.map((q) => ({ ...q, options: [...q.options] })),
    fields: f.fields.map((x) => ({ ...x, after: [...x.after] })),
    choices: f.choices.map((c) => ({ ...c })),
    default: f.default,
  };
}

/** Whether `field` is asked with `choice` (null: a form without choices, where a field `after` some is never). */
export function applies(field: Field, choice: string | null): boolean {
  return !field.after.length || (choice !== null && field.after.includes(choice));
}

// --- the answer ---------------------------------------------------------------------------------------------------

/** A question's answer: an option by its 0-based index, or the developer's own text. */
export const QuestionAnswer = z.union([
  z.strictObject({ option: z.number().int() }),
  z.strictObject({ text: z.string() }),
]);
export type QuestionAnswer = z.output<typeof QuestionAnswer>;

/** What a client sends back for a form (`resume(run, answer)`): untouched fields may be left out. */
export const Answer = z.object({
  choice: z.string().nullable().default(null),
  comment: z.string().nullable().default(null),
  answers: z.array(QuestionAnswer).default([]),
  values: z.record(z.string(), z.union([z.string(), z.boolean()])).default({}),
});
export type Answer = z.input<typeof Answer>;

/**
 * What the developer decided: the choice (null: a form without choices), their text (null: none), an answer per
 * question in order, and every field that applies to the choice — its default when untouched.
 */
export interface Decision {
  choice: string | null;
  comment: string | null;
  answers: QuestionAnswer[];
  values: Record<string, string | boolean>;
}

export class FormError extends Error {
  override name = 'FormError';
}

/** A field's value when the developer left it as it was. */
function defaultValue(field: Field): string | boolean {
  return field.type === 'confirm' ? field.default === 'true' : (field.default ?? '');
}

/**
 * The answer checked against the form: a choice of the form (none without choices); a comment where the choice takes
 * one — required: not empty — and none where it doesn't (empty is none); an answer per question, an option in range
 * or text that isn't empty; a value of its field's type, only for a field that applies to the choice. The fields
 * left out get their defaults.
 */
export function decide(form: FormRequest, input: Answer): Decision {
  const fail = (why: string) => new FormError(`${form.node}: ${why}`);
  const parsed = Answer.safeParse(input);
  if (!parsed.success) throw fail(`not an answer: ${z.prettifyError(parsed.error)}`);
  const answer = parsed.data;
  const comment = answer.comment?.trim() ? answer.comment : null;
  const chosen = form.choices.length ? form.choices.find((c) => c.name === answer.choice) : null;
  if (chosen === undefined) {
    const names = form.choices.map((c) => c.name).join(', ');
    throw fail(`no choice ${JSON.stringify(answer.choice)} (choices: ${names})`);
  }
  if (chosen === null && answer.choice !== null)
    throw fail(`the form has no choices, got ${JSON.stringify(answer.choice)}`);
  if (chosen?.comment === 'required' && comment === null) throw fail(`${chosen.name} needs a comment`);
  if (chosen?.comment === 'none' && comment !== null) throw fail(`${chosen.name} takes no comment`);
  if (answer.answers.length !== form.questions.length)
    throw fail(`${answer.answers.length} answers to ${form.questions.length} questions`);
  answer.answers.forEach((a, i) => {
    const q = form.questions[i];
    if (q === undefined) return;
    if ('option' in a && (a.option < 0 || a.option >= q.options.length))
      throw fail(`question ${i + 1}: no option ${a.option} (0 to ${q.options.length - 1})`);
    if ('text' in a && !a.text.trim()) throw fail(`question ${i + 1}: an empty answer`);
  });
  const fields = new Map(form.fields.map((f) => [f.name, f]));
  const values: Decision['values'] = {};
  for (const [name, value] of Object.entries(answer.values)) {
    const field = fields.get(name);
    if (field === undefined) throw fail(`no field ${name}`);
    if (!applies(field, answer.choice)) throw fail(`field ${name} is only after ${field.after.join(', ')}`);
    if (typeof value !== (field.type === 'confirm' ? 'boolean' : 'string'))
      throw fail(`field ${name}: ${field.type === 'confirm' ? 'yes or no' : 'text'} expected`);
    values[name] = value;
  }
  for (const field of form.fields)
    if (!(field.name in values) && applies(field, answer.choice)) values[field.name] = defaultValue(field);
  return { choice: answer.choice, comment, answers: answer.answers, values };
}
