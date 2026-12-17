import { expect, test } from 'bun:test';
import { render } from 'ink-testing-library';
import { answerForm, type FormIO } from '../src/cli/form.ts';
import { PromptView } from '../src/cli/prompts.tsx';
import { Screen } from '../src/cli/screen.ts';
import { InkView, Shell } from '../src/cli/ui.tsx';
import { request } from '../src/flow/form.ts';
import { choice, field, form } from './forms.ts';

test('an empty question returns to choices without submitting ask or leaking field values', async () => {
  const inputs = ['ask', ' ', 'approve'];
  const next = async () => {
    const value = inputs.shift();
    if (value === undefined) throw new Error('question trapped the dialog');
    return value;
  };
  const io: FormIO = {
    columns: 80,
    print: () => {},
    line: next,
    multiline: next,
    confirm: async () => true,
    edit: async () => null,
  };
  const gate = request(
    'gate',
    form({
      title: 'Code',
      choices: [choice('approve'), choice('ask')],
      fields: [field('question', 'Question', { type: 'multiline', after: ['ask'] })],
    }),
  );
  expect(await answerForm(gate, io)).toEqual({ choice: 'approve', comment: null, answers: [], values: {} });
  expect(inputs).toEqual([]);
});

test.each(['', 'unsent question'])('Esc cancels a multiline question with draft "%s"', async (draft) => {
  const submitted: string[] = [];
  const view = render(
    <PromptView
      prompt={{ kind: 'multiline', label: 'Question', cancellable: true, resolve: (text) => submitted.push(text) }}
    />,
  );
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (draft) view.stdin.write(draft);
    await new Promise((resolve) => setTimeout(resolve, 30));
    view.stdin.write('\x1b');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(submitted).toEqual(['']);
  } finally {
    view.unmount();
  }
});

test.each(['\x1b', '\x04'])('Ink form returns from ask on %j, then accepts a fresh question', async (cancel) => {
  const screen = new Screen(() => undefined);
  const view = InkView.over(screen, 80);
  const ui = render(<Shell screen={screen} />);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const key = async (text: string) => {
    ui.stdin.write(text);
    await settle();
  };
  const answer = view.ask(
    request(
      'gate',
      form({
        title: 'Gate',
        choices: [choice('approve'), choice('ask')],
        fields: [field('question', 'Question', { type: 'multiline', after: ['ask'] })],
      }),
    ),
  );
  try {
    await settle();
    await key('\x1b[B');
    await key('\r');
    expect(screen.prompt?.kind).toBe('multiline');
    expect(Bun.stripANSI(ui.lastFrame() ?? '')).toContain('Esc — назад');
    if (cancel === '\x1b') await key('discard this');
    await key(cancel);
    expect(screen.prompt?.kind).toBe('select');
    await key('\x1b[B');
    await key('\r');
    await key('Fresh question');
    await key('\x04');
    expect(await answer).toMatchObject({ choice: 'ask', values: { question: 'Fresh question' } });
  } finally {
    ui.unmount();
  }
});
