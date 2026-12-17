/** A decision checked against its form (`decide`, `src/flow/form.ts`): what is refused, and the defaults filled. */

import { expect, test } from 'bun:test';
import { decide, FormError, request, type Answer } from '../src/flow/form.ts';
import { choice, field, form } from './forms.ts';

const GATE = request(
  'gate',
  form({
    title: 'Gate',
    questions: [{ question: 'Tabs?', options: ['yes', 'no'], recommended: 0 }],
    fields: [
      field('box', 'Box', { default: 'dev0' }),
      field('sure', 'Sure', { type: 'confirm', default: 'true' }),
      field('why', 'Why', { type: 'multiline', after: ['redo'] }),
    ],
    choices: [
      choice('ok'),
      choice('redo', 'переделать', { comment: 'optional' }),
      choice('no', 'отказ', { comment: 'required' }),
    ],
  }),
);
const ONE = [{ option: 0 }];

test('decide: the choice, the answers and the values checked; every field that applies filled with its default', () => {
  expect(decide(GATE, { choice: 'ok', answers: ONE })).toEqual({
    choice: 'ok',
    comment: null,
    answers: ONE,
    values: { box: 'dev0', sure: true }, // `why` is only after redo
  });
  expect(
    decide(GATE, { choice: 'redo', comment: '  ', answers: [{ text: 'spaces' }], values: { why: 'x', sure: false } }),
  ).toEqual({
    choice: 'redo',
    comment: null, // an empty comment is none
    answers: [{ text: 'spaces' }],
    values: { box: 'dev0', sure: false, why: 'x' },
  });
  expect(decide(GATE, { choice: 'no', comment: 'не время', answers: ONE }).comment).toBe('не время');
});

test("decide: what doesn't fit the form is a FormError naming the node", () => {
  const refused: [Answer, string][] = [
    [{ choice: 'maybe', answers: ONE }, 'gate: no choice "maybe" (choices: ok, redo, no)'],
    [{ answers: ONE }, 'gate: no choice null (choices: ok, redo, no)'],
    [{ choice: 'no', answers: ONE }, 'gate: no needs a comment'],
    [{ choice: 'ok', comment: 'why', answers: ONE }, 'gate: ok takes no comment'],
    [{ choice: 'ok', answers: [] }, 'gate: 0 answers to 1 questions'],
    [{ choice: 'ok', answers: [{ option: 2 }] }, 'gate: question 1: no option 2 (0 to 1)'],
    [{ choice: 'ok', answers: [{ text: ' ' }] }, 'gate: question 1: an empty answer'],
    [{ choice: 'ok', answers: ONE, values: { size: '1' } }, 'gate: no field size'],
    [{ choice: 'ok', answers: ONE, values: { why: 'x' } }, 'gate: field why is only after redo'],
    [{ choice: 'ok', answers: ONE, values: { sure: 'yes' } }, 'gate: field sure: yes or no expected'],
    [{ choice: 'ok', answers: ONE, values: { box: true } }, 'gate: field box: text expected'],
  ];
  for (const [answer, message] of refused) expect(() => decide(GATE, answer)).toThrow(new FormError(message));
  expect(() => decide(GATE, { choice: 5 } as never)).toThrow(/^gate: not an answer: /);

  const choiceless = request('ask', form({ title: 'Ask', fields: [field('note', 'Note', { type: 'multiline' })] }));
  expect(() => decide(choiceless, { choice: 'ok' })).toThrow(new FormError('ask: the form has no choices, got "ok"'));
  expect(decide(choiceless, { comment: 'fine', values: { note: 'n' } })).toEqual({
    choice: null,
    comment: 'fine', // a form without choices takes a comment
    answers: [],
    values: { note: 'n' },
  });
});
