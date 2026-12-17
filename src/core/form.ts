/**
 * The forms as data: what a step asks the developer (`Form`) and what the run stops with (`FormRequest`) — what the
 * engine's events carry. How a form is checked and decided is `flow/form.ts`'s.
 */

export type Level = 'info' | 'warning' | 'danger';

/** Something to read: the text line by line as given, or rendered as markdown; `collapsed`: shown on demand. */
export interface Block {
  title: string | null;
  level: Level;
  text: string;
  markdown: boolean;
  collapsed: boolean;
}

/** A decision only the developer can make; `recommended` is the 0-based option the current work assumes. */
export interface Question {
  question: string;
  why?: string;
  options: readonly string[];
  recommended: number;
}

export type FieldType = 'text' | 'multiline' | 'confirm';

/**
 * A value besides the choice. Without `after` it can be filled before choosing; with `after`, only once one of those
 * choices is taken. A multiline field with a `default` is that text to edit; a confirm's `default` "true" is yes.
 */
export interface Field {
  name: string;
  label: string;
  type: FieldType;
  default: string | null;
  after: string[];
}

/** Whether a choice takes the developer's text: none, optional (empty: the scenario's own default), required. */
export type Comment = 'none' | 'optional' | 'required';

/** One way the form ends, its name the outcome; `danger`: a client asks again before taking it. */
export interface Choice {
  name: string;
  label: string;
  comment: Comment;
  level: Level;
}

export interface Form {
  title: string;
  blocks: Block[];
  questions: Question[];
  fields: Field[];
  choices: Choice[];
  default: string | null; // the expected choice by name
}

/** The form as a client draws it: the node's, empty blocks dropped. */
export interface FormRequest extends Form {
  node: string;
}
