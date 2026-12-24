import { PassThrough } from 'node:stream';
import { expect, test } from 'bun:test';
import { JsonlView } from '../src/cli/jsonl.ts';
import { AgentText, CommandOutput, Info } from '../src/core/events.ts';
import type { FormRequest } from '../src/flow/form.ts';

test('JSONL preserves the raw machine answer and scenario Markdown', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk) => {
    text += chunk.toString();
  });
  const view = new JsonlView(input, output, new PassThrough());
  try {
    view.event(new CommandOutput('build', 'stdout', 'output'));
    view.event(new CommandOutput('build', 'stderr', 'error'));
    view.event(new AgentText('review', '{"result":{"status":"satisfied"}}', 'scenario'));
    view.event(new Info('quality_review', '## Quality review\n\nЗамечаний нет', false, true));
    expect(
      text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { kind: 'command_output', node: 'build', stream: 'stdout', text: 'output' },
      { kind: 'command_output', node: 'build', stream: 'stderr', text: 'error' },
      { kind: 'agent_text', agent: 'review', text: '{"result":{"status":"satisfied"}}', audience: 'scenario' },
      {
        kind: 'info',
        source: 'quality_review',
        text: '## Quality review\n\nЗамечаний нет',
        warning: false,
        markdown: true,
      },
    ]);
    expect(JSON.parse(JSON.stringify(new AgentText('legacy', 'answer')))).toEqual({
      kind: 'agent_text',
      agent: 'legacy',
      text: 'answer',
    });
  } finally {
    await view.close();
  }
});

test('JSONL reads an answer with U+2028 and U+2029 inside its strings as one line', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const view = new JsonlView(input, output, new PassThrough());
  const form = {} as FormRequest; // `ask` doesn't look at it
  const comment = 'one\u2028two\u2029three';
  try {
    input.write(`${JSON.stringify({ choice: 'ok', comment })}\r\n`);
    input.end(JSON.stringify({ choice: 'last' })); // no line end after it
    expect(await view.ask(form)).toMatchObject({ choice: 'ok', comment });
    expect(await view.ask(form)).toMatchObject({ choice: 'last' });
    expect(await view.ask(form)).toBeNull();
    expect(output.read()).toBeNull(); // nothing refused
  } finally {
    await view.close();
  }
});
