/** musher's journal of a run as its supervisor reads it (`src/engine/run_journal.ts`): clipped entries, one line each, the text within its budget. */

import { describe, expect, test } from 'bun:test';
import { clip, clippedAnswer, JOURNAL_BUDGET, journalLine, journalText, LINE_MAX } from '../src/engine/run_journal.ts';
import type { JournalBody, JournalEntry } from '../src/engine/store.ts';

let seq = 0;
function entry(node: string | null, body: JournalBody): JournalEntry {
  return { seq: ++seq, ts: '2026-01-01T00:00:00Z', node, body };
}

const agent = (label: string, answer: unknown, node = 'review'): JournalEntry =>
  entry(node, { kind: 'agent', label, agent: 'checker', prompt: 'p', resume_prompt: null, answer });

describe('clip', () => {
  test('at most max characters, the cut marked where it is: the head, the tail, or both', () => {
    const text = 'a'.repeat(60) + 'b'.repeat(40);
    expect(clip('short', 10)).toBe('short');
    const head = clip(text, 50);
    expect(head).toBe(`${'a'.repeat(33)}…[67 chars cut]…`);
    expect(clip(text, 50, 'tail')).toBe(`…[67 chars cut]…${'b'.repeat(33)}`);
    expect(clip(text, 50, 'both')).toBe(`${'a'.repeat(25)}…[67 chars cut]…${'b'.repeat(8)}`);
    for (const keep of ['head', 'tail', 'both'] as const) expect(clip(text, 50, keep).length).toBeLessThanOrEqual(50);
  });

  test('an answer: a string clipped, a structure kept unless its YAML is too long', () => {
    expect(clippedAnswer({ text: 'ok' })).toEqual({ text: 'ok' });
    expect(clippedAnswer(undefined)).toBeNull();
    const long = clippedAnswer('x'.repeat(70_000)) as string;
    expect(long.length).toBeLessThanOrEqual(64_000);
    expect(long).toContain('chars cut]…');
    const big = clippedAnswer({ items: Array.from({ length: 5000 }, (_, i) => `item number ${i}`) });
    expect(typeof big).toBe('string');
    expect((big as string).length).toBeLessThanOrEqual(64_000);
  });
});

describe('a line per entry', () => {
  test('each kind its line: the node, what happened, the excerpt', () => {
    const lines = [
      entry(null, { kind: 'start', request: 'r', repo: '/r', flow: 'main', key: null }),
      agent('security', '\n  All good.\nmore'),
      entry('lint', {
        kind: 'command',
        command: 'make lint',
        exit_code: 2,
        output: 'x.go:1\n2 issues\n',
        canned: true,
      }),
      entry('lint', { kind: 'command', command: 'make', exit_code: 0, output: 'fine', canned: false }),
      entry('gate', {
        kind: 'form',
        title: 'Plan',
        choice: 'redo',
        comment: 'shorter\nplease',
        answers: [],
        values: {},
      }),
      entry('gate', { kind: 'form', title: 'Q', choice: null, comment: null, answers: ['yes'], values: {} }),
      entry('gate', { kind: 'remark', text: 'keep it short' }),
      entry('loop', { kind: 'say', text: '1/2', level: 'info' }),
      entry('loop', { kind: 'say', text: 'careful', level: 'danger' }),
      entry('a', { kind: 'checkpoint', outcome: 'ok', skipped: false, status: 'next', next: 'b', key: 'K-1' }),
      entry('b', { kind: 'checkpoint', outcome: '', skipped: true, status: 'next', next: 'c', key: null }),
      entry('c', { kind: 'checkpoint', outcome: 'abort', skipped: false, status: 'stopped', next: null, key: null }),
      entry('d', { kind: 'checkpoint', outcome: 'ok', skipped: false, status: 'done', next: null, key: null }),
      entry('e', { kind: 'failed', error: 'e: boom\nstack' }),
    ];
    expect(lines.map(journalLine)).toEqual([
      'run started (flow main)',
      '[review] security (checker): answered — All good. (17 chars)',
      '[lint] $ make lint → exit 2 — 2 issues (dry run)',
      '[lint] $ make → exit 0',
      '[gate] form «Plan»: redo — shorter',
      '[gate] form «Q»: answered',
      'remark: keep it short',
      '[loop] 1/2',
      '! [loop] careful',
      '[a] finished: ok → b (key K-1)',
      '[b] passed by → c',
      '[c] finished: abort → run stopped',
      '[d] finished: ok → run done',
      '[e] failed: e: boom',
    ]);
  });

  test('a line is at most LINE_MAX characters, on one line', () => {
    const line = journalLine(entry('x', { kind: 'remark', text: `${'word '.repeat(100)}\nnext` }));
    expect(line.length).toBe(LINE_MAX);
    expect(line).not.toContain('\n');
  });

  test('an entry of a kind this musher no longer writes (an older row) is named, never a crash', () => {
    const old = entry('deliver', { kind: 'git', op: 'push', error: 'rejected' } as unknown as JournalBody);
    expect(journalLine(old)).toBe('[deliver] git');
    expect(journalText({ request: 'r', key: null }, [old])).toContain('[deliver] git');
  });
});

describe('the text the supervisor reads', () => {
  test('the request and the key, every remark, the latest answer of each label, then the log', () => {
    const entries = [
      entry(null, { kind: 'start', request: 'fix it', repo: '/r', flow: 'main', key: null }),
      agent('security', { verdict: 'bad' }),
      entry('gate', { kind: 'remark', text: 'no new deps' }),
      agent('style', { text: 'fine' }),
      agent('security', { verdict: 'ok' }),
    ];
    const text = journalText({ request: 'fix it', key: 'ABC-1' }, entries);
    expect(text).toBe(
      [
        'Request: fix it\nKey: ABC-1',
        '## Remarks (they hold for the rest of the run)\n\n- no new deps',
        '## Latest answers',
        '### style — checker, step review\n\ntext: fine',
        '### security — checker, step review\n\nverdict: ok',
        '## Log\n\n' + entries.map(journalLine).join('\n'),
      ].join('\n\n'),
    );
    expect(journalText({ request: '', key: null }, [])).toBe('Request: —\n\n## Log\n\n(nothing yet)');
  });

  test("within the budget: the oldest lines dropped first and counted, answers that don't fit named", () => {
    const entries: JournalEntry[] = [];
    for (let i = 0; i < 200; i++) {
      entries.push(agent(`agent-${i % 20}`, { text: `${i} ${'x'.repeat(3_000)}` }, `step-${i}`));
      entries.push(
        entry(`step-${i}`, { kind: 'command', command: `make ${i}`, exit_code: 0, output: '', canned: false }),
      );
    }
    const text = journalText({ request: 'big', key: null }, entries);

    expect(text.length).toBeLessThanOrEqual(JOURNAL_BUDGET);
    expect(text).toContain('[step-199] $ make 199 → exit 0'); // the newest kept
    expect(text).not.toContain('[step-0] $ make 0 → exit 0');
    expect(text).toMatch(/… \d+ earlier entries not shown/);
    expect(text).toContain('### agent-19 — checker, step step-199'); // the latest answers first
    expect(text).toMatch(/Not shown \(no room\): agent-\d+/);
    expect(text.startsWith('Request: big')).toBe(true);
  });
});
