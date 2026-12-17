import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { TemplateError, Templates } from '../src/core/template.ts';
import { tempDir } from './toy.ts';

function templates(files: Record<string, string>): Templates {
  const dir = tempDir('musher-tpl-');
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return new Templates(dir);
}

test('renders with includes relative to the config, Jinja-like whitespace, trimmed', () => {
  const t = templates({
    'prompts/main.md':
      "Files:\n{{ (files | bullets) or '- none' }}\n{% include 'prompts/_scope.md' %}\n{% if extra %}\nextra\n{% endif %}\n",
    'prompts/_scope.md': 'Scope: {{ scope }}\n',
  });
  expect(t.renderFile('prompts/main.md', { files: ['a.go', 'b.go'], scope: 's', extra: false })).toBe(
    'Files:\n- a.go\n- b.go\nScope: s',
  );
  // as in Jinja: the partial's trailing newline and the one after the block tag are dropped
  expect(t.renderFile('prompts/main.md', { files: [], scope: 's', extra: true })).toBe('Files:\n- none\nScope: sextra');
});

test('outputting a missing or null name is an error', () => {
  const t = templates({ 'p.md': 'Hello {{ name }}' });
  expect(() => t.renderFile('p.md', {})).toThrow(TemplateError);
  expect(() => t.renderFile('p.md', { name: null })).toThrow(TemplateError);
  expect(t.render('{% if missing %}x{% endif %}ok', {})).toBe('ok'); // a test is not an output
});

test('doc() reads a markdown file or one of its sections', () => {
  const t = templates({ 'docs/x.md': '# X\n\nintro\n\n## A\n\nalpha\n\n## B\n\nbeta\n' });
  expect(t.render("{{ doc('docs/x.md', 'A') }}", {})).toBe('alpha');
  expect(t.render("{{ doc('docs/x.md', 'B') }}", {})).toBe('beta');
  expect(t.render("[{{ doc('docs/x.md', 'C') }}][{{ doc('docs/none.md') }}]", {})).toBe('[][]');
});

test('check reports a missing file and a syntax error', () => {
  const t = templates({ 'ok.md': '{{ a }}', 'broken.md': '{{ broken' });
  expect(t.check('ok.md')).toBeNull();
  expect(t.check('nope.md')).toBe('no prompt file nope.md');
  expect(t.check('broken.md')).toMatch(/^prompt broken.md: /);
});
