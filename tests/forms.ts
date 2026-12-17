/** Forms as the tests write them (`src/flow/form.ts` has the shapes only): a block, a field, a choice, a form. */

import type { Block, Choice, Field, Form } from '../src/flow/form.ts';

/** A block of text: plain lines unless `markdown`, at `info` level. */
export function text(body: string, opts: Partial<Omit<Block, 'text'>> = {}): Block {
  return { title: null, level: 'info', markdown: false, collapsed: false, ...opts, text: body };
}

/** A field: one line of text unless `type` says otherwise, asked whatever the choice unless `after`. */
export function field(name: string, label = name, opts: Partial<Omit<Field, 'name' | 'label'>> = {}): Field {
  return { type: 'text', default: null, after: [], ...opts, name, label };
}

/** A choice: no comment, at `info` level. */
export function choice(name: string, label = name, opts: Partial<Omit<Choice, 'name' | 'label'>> = {}): Choice {
  return { comment: 'none', level: 'info', ...opts, name, label };
}

/** A form: nothing but its title unless given. */
export function form(f: Partial<Form> & { title: string }): Form {
  return { blocks: [], questions: [], fields: [], choices: [], default: null, ...f };
}
