/** The CLI's pieces without a terminal: the journal, the status line, the form dialog, where a typed message goes. */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, test } from 'bun:test';
import pkg from '../package.json' with { type: 'json' };
import { paint, setColors, width, wrap } from '../src/cli/ansi.ts';
import { Dispatcher } from '../src/cli/dispatch.ts';
import { answerForm, type FormIO, type Picked } from '../src/cli/form.ts';
import { Journal } from '../src/cli/journal.ts';
import { main, type Io } from '../src/cli/main.ts';
import { Rail } from '../src/cli/rail.ts';
import { StatusLine } from '../src/cli/status_line.ts';
import { framed, home, markdownLines, panel } from '../src/cli/text.ts';
import { sourceVersion, VERSION } from '../src/cli/version.ts';
import {
  AgentFinished,
  AgentStarted,
  AgentText,
  AgentThinking,
  AgentToolCall,
  AgentToolFailed,
  CommandOutput,
  DeveloperMessage,
  DialogChanged,
  Info,
  NodeFinished,
  NodeStarted,
  Paused,
  RunStarted,
  Unpaused,
} from '../src/core/events.ts';
import { request, type Answer, type Block } from '../src/flow/form.ts';
import { FakeCommands } from './fake_commands.ts';
import { choice, field, form, text } from './forms.ts';
import { stagesAt } from './progress.ts';
import { tempDir } from './toy.ts';

setColors(false);

const strip = (text: string) => Bun.stripANSI(text);

describe('the journal', () => {
  test('command stdout is plain and stderr red, with no folding or extra blank lines', () => {
    const journal = new Journal();
    setColors(true);
    try {
      expect(journal.event(new CommandOutput('build', 'stdout', '  output'))).toEqual(['    output']);
      expect(journal.event(new CommandOutput('build', 'stderr', 'error'))).toEqual(['  \x1b[31merror\x1b[39m']);
      expect(journal.event(new CommandOutput('build', 'stdout', ''))).toEqual(['  ']);
    } finally {
      setColors(false);
    }
    expect(journal.event(new CommandOutput('build', 'stderr', 'error'))).toEqual(['  error']);
  });
  test("a node in a rule, its agents' lines, its end", () => {
    const j = new Journal({ columns: () => 30 });
    expect(j.event(new NodeStarted('verify'))).toEqual(['── verify ────────────────────']);
    j.event(new AgentStarted('verify'));
    expect(j.event(new AgentThinking('verify', 'hm'))).toEqual(['  ✻ hm']);
    expect(j.event(new AgentToolCall('verify', 'Bash', 'go build ./...'))).toEqual(['  ⏺ Bash go build ./...']);
    expect(j.event(new AgentText('verify', 'line 1\nline 2'))).toEqual(['  line 1', '  line 2']);
    expect(j.event(new AgentFinished('verify', 12.4, 3, 0.5, false))).toEqual(['  готово  12s · 3 хода · $0.50']);
    expect(j.event(new NodeFinished('verify', 13, 'broken', 'fix'))).toEqual(['✓ verify  13s · broken → fix']);
    expect(j.event(new NodeFinished('mr', 1, 'ok', 'end'))).toEqual(['✓ mr  1s · ok']);
    expect(j.event(new NodeFinished('plan', 0, 'skipped', 'code', [], [], true))).toEqual([
      '⊘ plan  0s · skipped → code',
    ]);
    expect(j.event(new NodeStarted('go.work', 'Работа'))).toEqual(['── Работа ────────────────────']); // the label
    expect(j.event(new Info('git', 'push x', true))).toEqual(['  git: push x']);
  });

  test("a step's rule once until it finishes: started again after a form's answer, no second one", () => {
    const j = new Journal({ columns: () => 20 });
    expect(j.event(new NodeStarted('approve'))).toEqual(['── approve ─────────']);
    expect(j.event(new NodeStarted('approve'))).toEqual([]); // the same step, after the answer
    expect(j.event(new NodeFinished('approve', 1, 'redo', 'write'))).toEqual(['✓ approve  1s · redo → write']);
    expect(j.event(new NodeStarted('write'))).toEqual(['── write ───────────']);
    j.event(new NodeFinished('write', 1, 'done', 'approve'));
    expect(j.event(new NodeStarted('approve'))).toEqual(['── approve ─────────']); // a new visit: its rule again
  });

  test('how an agent finished: готово or ✗ ошибка, its time, its turns (a real plural), its cost', () => {
    const j = new Journal();
    expect(j.event(new AgentFinished('a', 0, 1, 0, false))).toEqual(['  готово  0s · 1 ход · $0.00']);
    expect(j.event(new AgentFinished('a', 3.2, 2, null, true))).toEqual(['  ✗ ошибка  3s · 2 хода · $?']);
    expect(j.event(new AgentFinished('a', 61, 5, 1.234, false))).toEqual(['  готово  61s · 5 ходов · $1.23']);
    expect(j.event(new AgentFinished('a', 1, 21, 0, false))).toEqual(['  готово  1s · 21 ход · $0.00']);
  });

  test("the developer's messages as the engine delivered them, the pause; who runs and waits — nothing", () => {
    const j = new Journal();
    expect(j.event(new DeveloperMessage(['supervisor'], 'используй ретраи', 'supervisor'))).toEqual([
      '→ supervisor: используй ретраи',
    ]);
    // a message of several lines keeps its shape: the rest under the text's start
    expect(j.event(new DeveloperMessage(['supervisor'], 'пиши короче\nи по-русски', 'supervisor'))).toEqual([
      '→ supervisor: пиши короче',
      '              и по-русски',
    ]);
    expect(j.event(new DeveloperMessage(['coder', 'tester'], 'стоп', 'direct'))).toEqual(['→ coder, tester: стоп']);
    expect(j.event(new DeveloperMessage(['coder'], '', 'direct'))).toEqual(['→ coder: продолжай задачу']);
    expect(j.event(new DialogChanged(['coder'], ['coder']))).toEqual([]);
    expect(j.event(new Paused('code'))).toEqual([
      '⏸ пауза: агенты остановлены (продолжат в своей сессии), следующий шаг ждёт',
    ]);
    expect(j.event(new Unpaused('code'))).toEqual(['▶ продолжаем']);
  });

  test("the supervisor's answers as the counterpart of the developer's message; other sources' info as it was", () => {
    const j = new Journal();
    expect(j.event(new Info('supervisor', 'Понял, учту до конца прогона.'))).toEqual([
      '← supervisor: Понял, учту до конца прогона.',
    ]);
    expect(j.event(new Info('supervisor', 'первое\nвторое', true))).toEqual([
      '← supervisor: первое',
      '              второе',
    ]);
    expect(j.event(new Info('musher', 'прогон r — это K-1'))).toEqual(['  musher: прогон r — это K-1']);
    setColors(true);
    try {
      expect(j.event(new Info('supervisor', 'да\nнет'))).toEqual([
        `${paint('← supervisor:', 'bold', 'magenta')} да`,
        `${' '.repeat(14)}нет`,
      ]);
      expect(j.event(new DeveloperMessage(['supervisor'], 'а\nб', 'supervisor'))).toEqual([
        `${paint('→ supervisor:', 'bold', 'magenta')} ${paint('а', 'bold', 'magenta')}`,
        `${' '.repeat(14)}${paint('б', 'bold', 'magenta')}`,
      ]);
    } finally {
      setColors(false);
    }
  });

  test('the home directory as ~ in a tool call: a path, or a word of a command', () => {
    const j = new Journal();
    const dir = homedir();
    expect(j.event(new AgentToolCall('a', 'Read', `${dir}/git/x`))).toEqual(['  ⏺ Read ~/git/x']);
    expect(j.event(new AgentToolCall('a', 'Bash', `cd ${dir}/x && cat ${dir}`))).toEqual(['  ⏺ Bash cd ~/x && cat ~']);
    expect(home(`${dir}x/y`)).toBe(`${dir}x/y`); // another directory that only starts like it
    expect(home(`/opt${dir}`)).toBe(`/opt${dir}`);
  });

  test("agents' names only where several work at once in a node", () => {
    const j = new Journal();
    j.event(new NodeStarted('review'));
    j.event(new AgentStarted('review-security'));
    expect(j.event(new AgentText('review-security', 'alone so far'))).toEqual(['  alone so far']);
    j.event(new AgentStarted('review-errors'));
    expect(j.event(new AgentText('review-errors', 'x'))).toEqual(['  review-errors x']);
    j.event(new AgentFinished('review-errors', 1, 1, 0, false));
    expect(j.event(new AgentText('review-security', 'y'))).toEqual(['  review-security y']); // the rest of the node too
    j.event(new AgentFinished('review-security', 1, 1, 0, false));
    j.event(new NodeStarted('summarize'));
    j.event(new AgentStarted('summarize'));
    expect(j.event(new AgentText('summarize', 'z'))).toEqual(['  z']);
  });

  test('a block longer than 15 lines is folded, unless verbose', () => {
    const long = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const folded = new Journal().event(new AgentText('a', long));
    expect(folded).toHaveLength(16);
    expect(folded.at(-1)).toBe('  … (+5 строк, -v — целиком)');
    expect(new Journal({ verbose: true }).event(new AgentText('a', long))).toHaveLength(20);
  });

  test('scenario answers stay out of human output, while commentary, tools and errors remain visible', () => {
    for (const verbose of [false, true]) {
      const journal = new Journal({ verbose });
      expect(journal.event(new AgentText('review', '{"result":{"status":"satisfied"}}', 'scenario'))).toEqual([]);
      expect(journal.event(new AgentText('review', 'Checking the callers'))).toEqual(['  Checking the callers']);
      expect(journal.event(new AgentToolCall('review', 'Read', 'service.go'))).toEqual(['  ⏺ Read service.go']);
      expect(journal.event(new AgentToolFailed('review', 'Read', 'not found', false))).toEqual(['  ✗ Read: not found']);
      expect(journal.event(new AgentText('legacy', '{"title":"legacy"}'))).toEqual(['  {"title":"legacy"}']);
    }
  });

  test("a dry run's line, yellow, for the view to print when it is told the mode; a run_started says nothing of it", () => {
    const line = 'dry-run: агенты отвечают заготовками из musher.dry-run.yaml';
    expect(new Journal().dryRunLine()).toBe(line);
    expect(new Journal().event(new RunStarted('r', 'f', false, [], true))).toEqual([]); // the view was told at open
    setColors(true);
    try {
      expect(new Journal().dryRunLine()).toBe(paint(line, 'yellow'));
    } finally {
      setColors(false);
    }
  });

  test('scenario Markdown is rendered line by line with its source', () => {
    const journal = new Journal();
    expect(
      journal.event(
        new Info('quality_review', '## Quality review\n\n- **medium** `service.go:12`\n  Handle the error', true, true),
      ),
    ).toEqual(['  quality_review: Quality review', '  ', '  • medium service.go:12', '    Handle the error']);
  });
});

describe('markdown', () => {
  test("a code block's lines as written, its fences left out but an info string; # bold and underlined, ## bold", () => {
    const text = '# Title\n## Part\n```go\n# not a heading\n  **kept** `as is`\n```\n- **a** `b`\n~~~\nx\n~~~~\nafter';
    expect(markdownLines(text)).toEqual([
      'Title',
      'Part',
      'go',
      '# not a heading',
      '  **kept** `as is`',
      '• a b',
      'x',
      'after',
    ]);
    expect(markdownLines('```\nnever closed\n# still code')).toEqual(['never closed', '# still code']);
    setColors(true);
    try {
      const [title, part, info, , code] = markdownLines(text);
      expect(title).toBe(paint('Title', 'bold', 'underline'));
      expect(part).toBe(paint('Part', 'bold'));
      expect(info).toBe(paint('go', 'dim')); // the info string: dim, on a line of its own
      expect(code).toBe(`  ${paint('**kept** `as is`', 'cyan')}`); // cyan after its indent, no markup applied
    } finally {
      setColors(false);
    }
  });

  test("a fence's info string is never hidden: whatever follows the backticks is shown, dim, on its own line", () => {
    expect(markdownLines('```sh run this first: rm -rf ~\nls\n```')).toEqual(['sh run this first: rm -rf ~', 'ls']);
  });

  test('a line opening with backticks and holding another (a code span) is no fence: the line stays, the rest too', () => {
    const [first, ...rest] = markdownLines('```npm ci``` first\n# then\n- **this**');
    expect(first).toContain('npm ci');
    expect(first).toContain('first');
    expect(rest).toEqual(['then', '• this']); // markdown, not a code block
    expect(markdownLines('~~~ `go`\ncode\n~~~')).toEqual(['`go`', 'code']); // a tilde fence's info may hold one
  });

  test('a list item wrapped in a panel goes on under its text, not under its marker; other lines under their indent', () => {
    const rows = panel(
      [
        {
          title: 'T',
          body: ['• aaa bbb ccc ddd', '  • nested aaa bbb ccc', '12. one two three four', 'plain aaa bbb ccc ddd'],
          color: 'cyan',
        },
      ],
      20,
    );
    expect(rows).toEqual([
      '╭─ T ─────────────╮',
      '│ • aaa bbb ccc   │',
      '│   ddd           │',
      '│   • nested aaa  │',
      '│     bbb ccc     │',
      '│ 12. one two     │',
      '│     three four  │',
      '│ plain aaa bbb   │',
      '│ ccc ddd         │',
      '╰─────────────────╯',
    ]);
  });
});

describe('a frame', () => {
  test('a rectangle as wide as its widest line; a longer one wrapped at a space, its style carried to the next row', () => {
    setColors(true);
    try {
      const rows = framed('T', [`aaa bbb ${paint('ccc ddd', 'bold')} eee`], 'cyan', 16);
      expect(rows.map((r) => width(r))).toEqual([15, 15, 15, 15]);
      expect(rows.map(strip)).toEqual(['╭─ T ─────────╮', '│ aaa bbb ccc │', '│ ddd eee     │', '╰─────────────╯']);
      expect(rows[2]).toContain(`${'\x1b[1m'}ddd`); // the bold span goes on
      expect(wrap('abcdefghij', 4).map(strip)).toEqual(['abcd', 'efgh', 'ij']); // a word longer than a row is cut
      // several blocks: one rectangle, a rule with the next title between them; a warning's title in its colour
      const parts = panel(
        [
          { title: 'MR', body: ['text'], color: 'cyan' },
          { title: 'status', body: [], color: 'cyan' },
          { title: 'Stale', body: ['verify'], color: 'yellow' },
          { title: null, body: [], color: 'cyan' }, // nothing: left out
        ],
        40,
      );
      expect(parts.map(strip)).toEqual([
        '╭─ MR ─────╮',
        '│ text     │',
        '├┄ status ┄┤',
        '├┄ Stale ┄┄┤',
        '│ verify   │',
        '╰──────────╯',
      ]);
      expect(parts[3]).toContain(paint('Stale', 'bold', 'yellow'));
    } finally {
      setColors(false);
    }
  });
});

describe('the status line', () => {
  test('where the run is, what works, the totals pinned right', () => {
    const status = new StatusLine();
    status.started = 0;
    status.event(new NodeStarted('review'), 0);
    status.event({ kind: 'loop_progress', node: 'repos', index: 1, total: 2, item: 'provider' }, 0);
    status.event(new NodeFinished('test', 1, 'fix', 'fix', [{ node: 'test', outcome: 'fix', taken: 2, max: 2 }]), 0);
    status.event(new AgentStarted('review-security'), 10);
    status.event({ kind: 'agent_model', agent: 'review-security', model: 'opus', effort: 'high' }, 10);
    status.event(new AgentToolCall('review-security', 'Read', 'a.go'), 11);
    status.event(new AgentFinished('x', 1, 1, 0.25, false), 11);

    const line = strip(status.render(140, 75));

    expect(line).toMatch(
      /^. repos 1\/2 provider · review · test:fix 2\/2 │ review-security \(opus · high\) +│ ⏱ 1m15s · \$0\.25$/,
    );
    expect(status.rows(140, 75).map(strip)).toEqual(['  review-security   1m05s  ⏺ Read a.go']);
    for (const name of ['review-errors', 'review-structure', 'review-efficiency', 'review-readability'])
      status.event(new AgentStarted(`review:${name}`, name), 12);
    expect(strip(status.render(200, 75))).toMatch(
      /│ review-security \(opus · high\), review-errors, review-structure \+2 агента +│/,
    );
    expect(strip(status.render(40, 75))).toHaveLength(40);
    expect(strip(status.render(40, 75))).toMatch(/….*⏱ 1m15s · \$0\.25$/);
  });

  test("paused: ⏸ for the spinner, the agents' rows say so; a form's ? over it; the next start/resume isn't", () => {
    const status = new StatusLine();
    status.started = 0;
    status.event(new NodeStarted('code'), 0);
    status.event(new AgentStarted('code', 'coder'), 0);
    status.event(new AgentToolCall('code', 'Bash', 'go test'), 0);
    status.event(new Paused('code'), 1);
    expect(strip(status.render(80, 5))).toMatch(/^⏸ code │ coder/);
    expect(strip(status.render(80, 5, true))).toMatch(/^\? code/);
    expect(status.rows(80, 5).map(strip)).toEqual(['  code      5s  ⏸ пауза']);
    status.event(new Unpaused('code'), 2);
    expect(status.rows(80, 5).map(strip)).toEqual(['  code      5s  ⏺ Bash go test']);
    status.event(new AgentToolCall('code', 'Read', `${homedir()}/git/x`), 2);
    expect(status.rows(80, 5).map(strip)).toEqual(['  code      5s  ⏺ Read ~/git/x']); // the home directory as ~
    status.event(new Paused('code'), 3);
    status.event(new RunStarted('r', 'f', true), 4);
    expect(status.paused).toBe(false);
  });

  test('a dry run (the view told the mode): dry-run first, in every state, never cut; run_started tells it nothing of the mode', () => {
    const status = new StatusLine();
    status.started = 0;
    status.dryRun = true;
    status.event(new RunStarted('r', 'f', false, [], true), 0);
    status.event(new NodeStarted('write'), 0);
    status.event(new AgentStarted('write', 'writer'), 0);
    status.event({ kind: 'agent_model', agent: 'write', model: 'sonnet', effort: 'low' }, 0);

    expect(strip(status.render(80, 0))).toMatch(/^. dry-run │ write │ writer \(sonnet · low\) +│ ⏱ 0s$/);
    expect(strip(status.render(20, 0))).toMatch(/^. dry-run .*… +│ ⏱ 0s$/); // too narrow: the end goes, not the mark
    status.event(new Paused('write'), 1);
    expect(strip(status.render(80, 1))).toMatch(/^⏸ dry-run │ write │ writer/);
    status.idle(); // a form is asked
    status.event(new NodeStarted('approve'), 2);
    expect(strip(status.render(80, 3, true))).toMatch(/^\? dry-run │ approve +│ ⏱ 3s$/);
    setColors(true);
    try {
      expect(status.render(80, 3, true)).toContain(paint('dry-run', 'bold', 'yellow'));
    } finally {
      setColors(false);
    }

    status.event(new RunStarted('r', 'f', true), 4);
    expect(strip(status.render(80, 4))).toMatch(/^. dry-run │ approve +│ ⏱ 4s$/);
    expect(strip(new StatusLine().render(80, 0))).not.toContain('dry-run'); // not told: a live run's
  });
});

describe('the stages over the status line', () => {
  const STAGES = [
    { name: 'план', nodes: ['task', 'plan', 'approve'] },
    { name: 'jira', nodes: ['draft', 'publish'] },
    { name: 'код', nodes: ['code', 'review', 'verify'] },
    { name: 'MR', nodes: ['commit', 'mr'] },
  ];
  /**
   * The rail at `node` (`run_started`, then `node_finished` going there) with the scenario's marks for `from` (default:
   * the node itself; a detour's are those of the step it left).
   */
  const at = (node: string, opts: Parameters<typeof stagesAt>[2] & { from?: string } = {}) => {
    const rail = new Rail();
    rail.event(new RunStarted('r1', 'flow', false, stagesAt(STAGES, 'task')));
    rail.event(new NodeFinished('x', 0, 'done', node, [], stagesAt(STAGES, opts.from ?? node, opts)));
    return (columns: number) => strip(rail.render(columns).join('\n') || '(rule)');
  };

  test('behind ✔, passed by ⊘, the current one with its nodes, ahead ○; stretched to the width, its place pinned right', () => {
    const row = at('review', { behind: ['план', 'jira'] });
    expect(row(70)).toBe(`✔ план ━━━━━━━━ ✔ jira ━━━━━━━━ ◉ код ●◐○ ┄┄┄┄┄┄┄┄ ○ MR ${'─'.repeat(9)} 7/10`);
    expect(row(70)).toHaveLength(70);
    expect(at('code', { behind: ['план'] })(60)).toMatch(/^✔ план ━+ ⊘ jira ━+ ◉ код ◐○○ /);
    expect(at('verify', { behind: ['план', 'jira'], skipped: ['review'] })(60)).toMatch(/◉ код ●⊘◐ /);
  });

  test("a detour by its stage; the marks are the scenario's: what it puts ahead again is ahead", () => {
    expect(at('fix', { behind: ['план', 'jira'], from: 'code' })(60)).toMatch(/◉ код ◐○○ ↻ fix ┄+ ○ MR ─+$/); // no place on the line
    expect(at('plan')(80)).toMatch(/^◉ план ●◐○ ┄+ ○ jira ┄+ ○ код ┄+ ○ MR ─* 2\/10$/);
  });

  test('too many for a row: wrapped between stages, every one named, the place on the last row', () => {
    const row = at('code', { behind: ['план', 'jira'] });
    expect(row(50)).toBe('✔ план ━━━━ ✔ jira ━━━━ ◉ код ◐○○ ┄┄┄┄ ○ MR ─ 6/10');
    expect(row(30)).toBe('✔ план ━━ ✔ jira ━━\n◉ код ◐○○ ┄┄ ○ MR ─────── 6/10');
    expect(strip(new Rail().render(80).join('\n') || '(rule)')).toBe('(rule)'); // no stages yet
    const none = new Rail();
    none.event(new RunStarted('r1', 'flow', false, []));
    expect(none.render(80)).toEqual([]); // a flow without stages
  });

  test('a current stage of more than 8 steps: counted — the place of the one at work, else how many are done', () => {
    const steps = Array.from({ length: 18 }, (_, i) => `c${i + 1}`);
    const long = [
      { name: 'план', nodes: ['plan'] },
      { name: 'код', nodes: steps },
      { name: 'MR', nodes: ['mr'] },
    ];
    const marks = stagesAt(long, 'c6', { behind: ['план'], skipped: ['c4'] }); // ●●●⊘●◐○…
    const rail = new Rail();
    rail.event(new RunStarted('r1', 'flow', false, marks));
    rail.event(new NodeStarted('c6'));
    expect(strip(rail.render(60).join('\n'))).toBe('✔ план ━━━━━━━━ ◉ код 6/18 ┄┄┄┄┄┄┄┄ ○ MR ────────────── 7/20');

    // none at work in the stage (a detour): how many are done
    const left = marks.map((stage) => ({
      ...stage,
      nodes: stage.nodes.map((node) =>
        node.mark === 'NODE_MARK_CURRENT' ? { ...node, mark: 'NODE_MARK_AHEAD' as const } : node,
      ),
    }));
    const detour = new Rail();
    detour.event(new RunStarted('r1', 'flow', false, left));
    detour.event(new NodeStarted('fix'));
    expect(strip(detour.render(60).join('\n'))).toBe('✔ план ━━━━━━━━ ◉ код 4/18 ↻ fix ┄┄┄┄┄┄┄┄ ○ MR ─────────────');

    const eight = new Rail(); // 8 steps: dots
    eight.event(new RunStarted('r1', 'flow', false, stagesAt([{ name: 'код', nodes: steps.slice(0, 8) }], 'c3')));
    eight.event(new NodeStarted('c3'));
    expect(strip(eight.render(40).join('\n'))).toBe('◉ код ●●◐○○○○○ ───────────────────── 3/8');
  });

  test('more rows than that: the labels behind go, then ahead, then the nodes, then counted; too narrow, the plain rule', () => {
    const stages = Array.from({ length: 12 }, (_, i) => ({ name: `stage-${i}`, nodes: [`n${i}`, `m${i}`] }));
    const rail = new Rail();
    rail.event(
      new RunStarted('r1', 'flow', true, stagesAt(stages, 'n5', { behind: stages.slice(0, 5).map((s) => s.name) })),
    );
    rail.event(new NodeStarted('n5'));
    const row = (columns: number) => strip(rail.render(columns).join('\n') || '(rule)');
    expect(row(46).split('\n')).toEqual([
      '✔ stage-0 ━━ ✔ stage-1 ━━ ✔ stage-2 ━━',
      '✔ stage-3 ━━ ✔ stage-4 ━━ ◉ stage-5 ◐○ ┄┄',
      '○ stage-6 ┄┄ ○ stage-7 ┄┄ ○ stage-8 ┄┄',
      '○ stage-9 ┄┄ ○ stage-10 ┄┄ ○ stage-11 ── 11/24',
    ]);
    expect(row(40)).toBe('✔━✔━✔━✔━✔━ ◉ stage-5 ┄○┄○┄○┄○┄○┄○ 11/24'); // 5 rows: one, with fewer names
    expect(row(30)).toBe('✔×5 ━ ◉ stage-5 ┄ ○×6 ── 11/24');
    expect(row(20)).toBe('(rule)');
  });
});

/** A form dialog answered from a script: each `line`/`multiline`/`confirm` takes the next answer. */
function scripted(answers: (string | boolean)[], edits: (string | null)[] = []) {
  const shown: string[] = [];
  const asked: string[] = [];
  const next = () => {
    if (!answers.length) throw new Error(`no answer left; asked: ${asked.join(' | ')}`);
    return answers.shift();
  };
  const io: FormIO = {
    columns: 60,
    print: (l) => shown.push(...l),
    line: async (prompt, initial = '') => {
      asked.push(prompt);
      const answer = String(next());
      return answer === '' ? initial : answer;
    },
    multiline: async (label) => (asked.push(label), String(next())),
    confirm: async (prompt) => (asked.push(prompt), Boolean(next())),
    edit: async () => edits.shift() ?? null,
  };
  return { io, shown, asked };
}

describe('the form dialog', () => {
  test("questions: Enter takes the recommended option, a number another, any text is the developer's own", async () => {
    const f = form({
      title: 'Q',
      questions: [
        { question: 'A?', options: ['x', 'y'], recommended: 1 },
        { question: 'B?', options: ['x', 'y'], recommended: 0 },
        { question: 'C?', why: 'matters', options: ['x'], recommended: 0 },
      ],
    });
    const { io, shown } = scripted(['', '2', 'своё', 'нет замечаний']);

    const answer = await answerForm(request('ask', f), io);

    expect(answer).toEqual({
      answers: [{ option: 1 }, { option: 1 }, { text: 'своё' }],
      comment: 'нет замечаний', // a form without choices: the remarks on its questions
      values: {},
    });
    expect(shown).toContain('      2) y  ← рекомендую');
    expect(shown).toContain('      matters');
  });

  test("choices: Enter — the default, a key (a name's first free letter), typed text — the choice taking a comment; then the fields after it", async () => {
    const f = form({
      title: 'Gate',
      blocks: [
        text('# Head\n- item', { title: 'Plan', markdown: true }),
        text('a\nb', { title: 'Lines', level: 'warning' }),
      ],
      fields: [
        field('box', 'Box', { default: 'dev0', after: ['ok'] }),
        field('note', 'Note', { type: 'multiline', after: ['fix'] }),
      ],
      default: 'ok',
      choices: [
        choice('ok', 'дальше'),
        choice('fix', 'замечания', { comment: 'optional' }),
        choice('stop', 'стоп', { level: 'danger' }),
      ],
    });
    const run = async (answers: (string | boolean)[]) => {
      const s = scripted(answers);
      return { answer: await answerForm(request('gate', f), s.io), ...s };
    };

    const enter = await run(['', '']); // Enter: ok; the box field keeps its default
    expect(enter.answer).toEqual({ choice: 'ok', comment: null, answers: [], values: { box: 'dev0' } });
    expect(enter.asked[0]).toBe('Enter, o — дальше · f — замечания · s — стоп · текст — замечания');
    expect(enter.shown).toEqual([
      `── Gate ${'─'.repeat(52)}`,
      '╭─ Plan ──╮',
      '│ Head    │',
      '│ • item  │',
      '├┄ Lines ┄┤',
      '│ a       │',
      '│ b       │',
      '╰─────────╯',
    ]);

    const typed = await run(['переименуй X', 'строка']);
    expect(typed.answer).toMatchObject({ choice: 'fix', comment: 'переименуй X', values: { note: 'строка' } });

    const keyed = await run(['f', '', 'строка']); // by its key: the comment asked after, none given
    expect(keyed.answer).toMatchObject({ choice: 'fix', comment: null, values: { note: 'строка' } });
    expect(keyed.asked[1]).toBe('замечания — комментарий (Enter — нет)');

    const declined = await run(['s', false, 's', true]); // a danger choice confirmed: said no, asked again
    expect(declined.answer).toMatchObject({ choice: 'stop', values: {} });
    expect(declined.asked).toContain('стоп?');
  });

  test('an unknown key, a collapsed block and a text to edit keep the dialog going', async () => {
    const f = form({
      title: 'MR',
      blocks: [text('the plan', { title: 'English', collapsed: true })],
      fields: [field('plan', 'план', { type: 'multiline', default: '- old' })],
      choices: [choice('approve', 'создать MR'), choice('abort', 'прервать')],
    });
    const { io, shown, asked } = scripted(['zzz', 'e', 'p', 'p', 'a'], ['- new', '- new']); // the second edit changes nothing

    const answer: Answer = await answerForm(request('review_gate', f), io);

    expect(asked[0]).toBe('a — создать MR · b — прервать · p — править: план · e — показать: English');
    expect(answer).toEqual({ choice: 'approve', comment: null, answers: [], values: { plan: '- new' } });
    expect(shown).toContain('Нет такого варианта.');
    expect(shown).toContainEqual(expect.stringMatching(/^╭─ English ─+╮$/)); // the block's title, not the entry's
    expect(shown).toContainEqual(expect.stringMatching(/^│ the plan +│$/));
    expect(shown).toContainEqual(expect.stringMatching(/^╭─ Новый текст ─+╮$/));
    expect(shown).toContain('Без изменений.');
  });

  test("in the terminal the choices are a list like a question's: the cursor on the default, the comment's choice in its place opening the own answer", async () => {
    const f = form({
      title: 'План',
      default: 'stop',
      fields: [field('plan', 'план', { type: 'multiline', default: '- old' })],
      choices: [
        choice('ok', 'утвердить'),
        choice('fix', 'замечания', { comment: 'optional' }),
        choice('stop', 'отклонить', { level: 'danger' }),
      ],
    });
    const lists: unknown[] = [];
    const picks: Picked[] = [{ index: 2 }, { index: 2 }, { index: 3 }, { text: '  короче  ' }];
    const { io, shown } = scripted([false, true]);
    io.select = async (list) => (lists.push(list), picks.shift() ?? { index: 2 });

    const first = await answerForm(request('plan', f), io); // отклонить: confirm says no — the list again; then yes
    expect(first).toEqual({ choice: 'stop', comment: null, answers: [], values: {} });
    expect(lists[0]).toStrictEqual({
      options: [
        { label: 'утвердить' }, // as the form has them
        { label: 'замечания', opens: true }, // the comment's choice: its row opens the own answer
        { label: 'отклонить', tone: 'danger' },
        { label: 'править: план', tone: 'action' }, // no decision: drawn dim
      ],
      initial: 2, // the default
      other: null,
      header: ['План'],
      mark: null,
    });
    expect(shown).toContain('  → отклонить');

    const second = await answerForm(request('plan', f), io); // править (nothing changed), then own text
    expect(second).toMatchObject({ choice: 'fix', comment: 'короче' });
    expect(shown).toContain('  → замечания: короче');
  });

  test("one heading for a form's content: the first block's frame takes the title when it has none or the same; else a rule", async () => {
    const heads = async (blocks: Block[]) => {
      const { io, shown } = scripted(['']); // Enter: the default
      const f = form({ title: 'Заметка', blocks, choices: [choice('ok')], default: 'ok' });
      await answerForm(request('gate', f), io);
      return shown;
    };
    expect(await heads([text('первая версия'), text('b', { title: 'Ещё' })])).toEqual([
      '╭─ Заметка ─────╮',
      '│ первая версия │',
      '├┄ Ещё ┄┄┄┄┄┄┄┄┄┤',
      '│ b             │',
      '╰───────────────╯',
    ]);
    expect((await heads([text('x', { title: 'Заметка' })]))[0]).toMatch(/^╭─ Заметка ─+╮$/); // the same title: once
    const own = await heads([text('x', { title: 'Черновик' })]); // a title of its own: the rule stays
    expect([own[0], own[1]]).toEqual([`── Заметка ${'─'.repeat(49)}`, expect.stringMatching(/^╭─ Черновик ─+╮$/)]);
    expect(await heads([])).toEqual([`── Заметка ${'─'.repeat(49)}`]); // no blocks: the rule alone
  });

  test("a form of fields only asks them; a multiline one until it isn't empty", async () => {
    const f = form({ title: 'Новый прогон', fields: [field('task', 'Задача', { type: 'multiline' })] });
    const { io, shown } = scripted(['  ', 'ABC-5\nтолько GET']);
    expect(await answerForm(request('task', f), io)).toEqual({ answers: [], values: { task: 'ABC-5\nтолько GET' } });
    expect(shown).toContain('Пусто — введи текст.');
  });

  test('a required comment: an empty one goes back to the choices', async () => {
    const f = form({ title: 'Why', choices: [choice('no', 'отказ', { comment: 'required' }), choice('yes', 'да')] });
    const { io, shown } = scripted(['n', '', 'n', 'не время']);
    expect(await answerForm(request('why', f), io)).toMatchObject({ choice: 'no', comment: 'не время' });
    expect(shown).toContain('Без комментария этот вариант не выбрать.');
  });
});

describe("the input line's commands", () => {
  test("a message goes where the engine sends it (to whom it is given, if anyone); a refusal is printed — not an empty message's", () => {
    const engine = new FakeCommands();
    const printed: string[] = [];
    const d = new Dispatcher(engine, (line) => printed.push(line), true);

    d.dispatch('используй ретраи');
    d.dispatch('почему так?', { agent: 'coder' });
    engine.answer = { kind: 'refused', reason: 'нет агента ghost' };
    d.dispatch('эй', { agent: 'ghost' });
    d.dispatch(''); // Enter with nobody waiting: refused, nothing to say

    expect(engine.messages).toEqual([
      ['используй ретраи', undefined],
      ['почему так?', { agent: 'coder' }],
      ['эй', { agent: 'ghost' }],
      ['', undefined],
    ]);
    expect(printed).toEqual(['не отправлено: нет агента ghost']);
  });

  test("the prompt follows the engine's events — who waits, the pause; Tab goes round the recipients, the current agent first", () => {
    const engine = new FakeCommands();
    const d = new Dispatcher(engine, () => undefined, true);
    expect(d.idle()).toEqual({
      prompt: '', // nobody waits: no lead, the rule holds the keys alone
      keys: ['Ctrl+T — написать агенту', 'Esc — пауза', 'Ctrl+R — размышления'], // nothing to pass by
    });
    expect(d.typing()).toEqual({
      prompt: 'supervisor › ',
      keys: ['Enter — отправить', 'Esc — отмена', 'Shift+Enter — новая строка'], // nobody else to give it to
    });
    // what the view has, last: a worktree to open while idle, attachments while typing — never the other one
    expect([d.idle(true).keys, d.typing(undefined, true).keys]).toEqual([
      ['Ctrl+T — написать агенту', 'Esc — пауза', 'Ctrl+R — размышления', 'Ctrl+O — редактор'],
      ['Enter — отправить', 'Esc — отмена', 'Shift+Enter — новая строка', 'Ctrl+V — вложить'],
    ]);

    d.event(new DialogChanged(['coder', 'tester'], []));
    engine.agents = ['tester', 'coder']; // the engine's order: tester said something last
    expect(d.typing()).toEqual({
      prompt: 'supervisor › ',
      keys: [
        'Enter — отправить',
        'Esc — отмена', // the way out right after the main key: a narrow rule drops from the end
        'Tab — кому: tester, coder, supervisor, всем',
        'Shift+Enter — новая строка',
      ],
    });
    const first = d.next(undefined);
    expect(first).toEqual({ agent: 'tester' }); // the current agent
    expect([d.next(first), d.next({ agent: 'coder' }), d.next('supervisor'), d.next('everyone')]).toEqual([
      { agent: 'coder' },
      'supervisor',
      'everyone',
      { agent: 'tester' },
    ]);
    expect(d.typing({ agent: 'coder' }).prompt).toBe('coder › ');
    expect(d.typing('everyone').prompt).toBe('всем › ');

    d.event(new DialogChanged(['coder', 'tester'], ['coder']));
    engine.agents = ['coder', 'tester']; // the one waiting is current
    engine.skippable = true; // the step at work may be passed by
    expect(d.idle()).toEqual({
      prompt: 'coder ждёт ответа › ',
      keys: ['Ctrl+T — ответить', 'Enter — пусть продолжает', 'Ctrl+R — размышления', 'Ctrl+S — пропуск шага'],
    });
    expect(d.typing()).toEqual({
      prompt: 'ответ coder › ',
      keys: [
        'Enter — отправить (пусто — пусть продолжает)',
        'Esc — отмена',
        'Tab — кому: coder, tester, supervisor, всем',
        'Shift+Enter — новая строка',
      ],
    });
    expect(d.next(undefined)).toEqual({ agent: 'tester' }); // the reply is coder's already: Tab goes on from it

    d.event(new Paused('code'));
    expect([d.paused, d.idle()]).toEqual([
      true,
      {
        prompt: '⏸ пауза · ',
        keys: [
          'Enter — продолжить',
          'Ctrl+C — остановить',
          'Ctrl+T — написать',
          'Ctrl+S — пропуск шага',
          'Ctrl+R — размышления',
        ],
      },
    ]);
    d.event(new Unpaused('code'));
    expect(d.paused).toBe(false);
    d.event(new Paused('code'));
    d.event(new RunStarted('r', 'f', true)); // the next start/resume: nothing of the last one
    expect([d.paused, d.idle().prompt]).toEqual([false, '']);
  });

  test('without a supervisor: to the agents at work — the one there is, or all of them', () => {
    const engine = new FakeCommands();
    const printed: string[] = [];
    const d = new Dispatcher(engine, (line) => printed.push(line));
    expect(d.idle().keys[0]).toBe('Ctrl+T — написать агентам');
    d.event(new DialogChanged(['coder'], []));
    engine.agents = ['coder'];
    expect(d.typing()).toEqual({
      prompt: 'coder › ',
      keys: ['Enter — отправить', 'Esc — отмена', 'Shift+Enter — новая строка'],
    });
    d.event(new DialogChanged(['coder', 'tester'], []));
    engine.agents = ['coder', 'tester'];
    expect(d.typing().prompt).toBe('всем › ');
    expect(d.next(undefined)).toEqual({ agent: 'coder' });

    engine.pausing = { refused: 'прогон уже на паузе' };
    engine.skips = [{ refused: 'нельзя' }];
    d.pause();
    d.unpause();
    d.skip();
    expect(engine.asked).toEqual(['pause', 'unpause', 'skip']);
    expect(printed).toEqual(['прогон уже на паузе', 'прогон уже на паузе', 'нельзя']);
  });
});

describe("a form's text editor", () => {
  test("musher.yaml's, else $VISUAL / $EDITOR, else vi; a windowed one waited for (--wait)", async () => {
    const { textEditor } = await import('../src/cli/editor.ts');
    expect(textEditor('cursor', {})).toEqual({ command: 'cursor', args: ['--wait'], windowed: true });
    expect(textEditor('/usr/local/bin/code -n', {})).toEqual({
      command: '/usr/local/bin/code',
      args: ['-n', '--wait'],
      windowed: true,
    });
    expect(textEditor('zed -w', {})).toEqual({ command: 'zed', args: ['-w'], windowed: true });
    expect(textEditor(null, { VISUAL: 'nvim', EDITOR: 'nano' })).toEqual({
      command: 'nvim',
      args: [],
      windowed: false,
    });
    expect(textEditor(null, {})).toEqual({ command: 'vi', args: [], windowed: false });
  });

  test('the text in a file, the file its first argument; a windowed one off the terminal, said so', async () => {
    const { editText } = await import('../src/cli/editor.ts');
    const said: string[] = [];
    const script = join(tempDir('musher-editor-'), 'append');
    writeFileSync(script, '#!/bin/sh\nprintf "\\n- new" >> "$1"\n', { mode: 0o755 }); // a "windowed" editor: appends to its first argument
    const edited = await editText(
      '- old',
      { command: script, args: [], windowed: true },
      { waiting: (l) => said.push(l) },
    );
    expect(edited).toBe('- old\n- new');
    expect(said).toEqual([expect.stringMatching(/^→ \/.+append \/.+\/text\.md — сохрани и закрой вкладку/)]);
    let handed = 0;
    const terminal = async (run: () => void) => (handed++, run());
    expect(await editText('x', { command: 'false', args: [], windowed: false }, { terminal })).toBeNull(); // failed: null
    expect(handed).toBe(1);
  });
});

describe('--version', () => {
  test('a Bun Git install reports the installed SHA even when the requested tag moved', () => {
    const project = tempDir();
    const installed = join(project, 'node_modules', 'musher');
    const commit = '0123456789'.repeat(4);
    const url = 'git+ssh://git@example.org/team/musher.git';
    const writeLock = (ref: string, resolved = commit) =>
      writeFileSync(
        join(project, 'bun.lock'),
        JSON.stringify({
          workspaces: { '': { dependencies: { musher: `${url}#${ref}` } } },
          packages: { musher: [`musher@${url}#${resolved}`, {}, resolved] },
        }),
      );
    try {
      mkdirSync(installed, { recursive: true });
      expect(sourceVersion(installed)).toBe(pkg.version);
      writeFileSync(join(installed, '.bun-tag'), commit);
      expect(sourceVersion(installed)).toBe(`${pkg.version}+0123456`);
      writeLock('v1.2.3');
      expect(sourceVersion(installed)).toBe(`${pkg.version}+0123456`);
      writeLock('v1.2.3', 'f'.repeat(40));
      expect(sourceVersion(installed)).toBe(`${pkg.version}+0123456`);
      writeFileSync(join(installed, '.bun-tag'), 'bad marker');
      expect(sourceVersion(installed)).toBe(pkg.version);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test('the version on stdout, exit 0', async () => {
    const out = new PassThrough();
    const err = new PassThrough();
    let stdout = '';
    let stderr = '';
    out.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    err.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const io: Io = { stdin: new PassThrough(), stdout: out, stderr: err, cwd: process.cwd() };
    expect(await main(['--version'], io)).toBe(0);
    expect(stdout).toBe(`${VERSION}\n`);
    expect(stderr).toBe('');
  });
});
