/**
 * A form's text edited in the developer's editor: musher.yaml's `editor`, else $VISUAL / $EDITOR, else vi, split into
 * words as a shell does (a path with spaces goes in quotes). A terminal editor takes over the terminal; a windowed one
 * (VS Code, Zed, the JetBrains IDEs) is started with `--wait` and waited for.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { runProcess } from '../core/process.ts';
import { shellWords } from '../core/shell.ts';

/** `<command> <file> [args]`; a windowed one keeps off the terminal and is waited for. */
export interface TextEditor {
  command: string;
  args: string[];
  windowed: boolean;
}

// editors with a window of their own: `--wait` makes their CLI return when the file's tab is closed
const WINDOWED = new Set([
  'code',
  'code-insiders',
  'cursor',
  'windsurf',
  'zed',
  'subl',
  'idea',
  'goland',
  'webstorm',
  'phpstorm',
  'pycharm',
  'rubymine',
  'clion',
  'rider',
]);

/** The editor's command line split as a shell does; with a quote left open, at its whitespace. */
export function textEditor(configured: string | null, env: NodeJS.ProcessEnv = process.env): TextEditor {
  const line = configured || env.VISUAL || env.EDITOR || 'vi';
  const [command = 'vi', ...args] = shellWords(line) ?? line.split(/\s+/).filter(Boolean);
  const windowed = WINDOWED.has(basename(command));
  if (windowed && !args.includes('--wait') && !args.includes('-w')) args.push('--wait');
  return { command, args, windowed };
}

interface EditOptions {
  /** How a terminal editor gets the terminal (the UI hands it over and redraws after); none: it just runs. */
  terminal?: ((run: () => void) => Promise<unknown>) | null;
  /** Told that a windowed editor is being waited for. */
  waiting?: (line: string) => void;
}

/** The text edited in a temp file; null when the editor failed. */
export async function editText(text: string, editor: TextEditor, opts: EditOptions = {}): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), 'musher-edit-'));
  const file = join(dir, 'text.md');
  const argv = [file, ...editor.args];
  try {
    writeFileSync(file, text);
    const exit: { status: number | null } = { status: null };
    if (editor.windowed) {
      opts.waiting?.(`→ ${editor.command} ${file} — сохрани и закрой вкладку, чтобы продолжить`);
      exit.status = (await runProcess(editor.command, argv, { output: 'ignore' })).code;
    } else {
      const run = () => void (exit.status = spawnSync(editor.command, argv, { stdio: 'inherit' }).status);
      if (opts.terminal) await opts.terminal(run);
      else run();
    }
    return exit.status === 0 ? readFileSync(file, 'utf8') : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
