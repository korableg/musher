/**
 * The system clipboard, read by musher itself on Ctrl+V: a terminal pastes text only (bracketed paste) — an image or a
 * file copied in Finder never reaches a program through it. What is there, in this order: files (copied in a file
 * manager), an image (as PNG), text. macOS: `osascript` (JXA over AppKit's NSPasteboard; a TIFF made PNG), Linux:
 * `wl-paste` (Wayland), else `xclip` (X11). Tests give a `Clipboard` of their own.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../core/process.ts';

/** What the clipboard holds; null — nothing musher can take. */
export type ClipboardContent =
  { kind: 'image'; png: Uint8Array } | { kind: 'files'; paths: string[] } | { kind: 'text'; text: string } | null;

export interface Clipboard {
  /** Rejects when the clipboard can't be read (no reader on this system, the reader failed). */
  read(): Promise<ClipboardContent>;
}

/** A command's exit code (127: no such program) and output. */
export type Run = (
  argv: readonly string[],
  timeoutMs: number,
) => Promise<{ code: number; stdout: Buffer; stderr: string }>;

const TIMEOUT_MS = 5000;

/** The clipboard of this system. */
export function systemClipboard(platform: NodeJS.Platform = process.platform): Clipboard {
  if (platform === 'darwin') return macClipboard();
  if (platform === 'linux') return linuxClipboard();
  return { read: () => Promise.reject(new Error(`нечем прочитать на ${platform}`)) };
}

/**
 * The script `osascript -l JavaScript` runs: one JSON line — `{kind: "files", paths}`, `{kind: "image"}` (the PNG
 * written to the path it is given), `{kind: "text", text}` or `null`.
 */
export const MAC_SCRIPT = `ObjC.import("AppKit");
function nil(o) {
  return o === undefined || o === null || (typeof o.isNil === "function" && o.isNil());
}
function run(argv) {
  const board = $.NSPasteboard.generalPasteboard;
  const urls = board.readObjectsForClassesOptions($([$.NSURL]), $({}));
  const paths = [];
  for (let i = 0; !nil(urls) && i < urls.count; i++) {
    const url = urls.objectAtIndex(i);
    if (url.isFileURL) paths.push(ObjC.unwrap(url.path));
  }
  if (paths.length) return JSON.stringify({ kind: "files", paths: paths });
  let png = board.dataForType($.NSPasteboardTypePNG);
  if (nil(png)) {
    const tiff = board.dataForType($.NSPasteboardTypeTIFF);
    if (!nil(tiff)) png = $.NSBitmapImageRep.imageRepWithData(tiff).representationUsingTypeProperties(4, $({})); // 4: PNG
  }
  if (!nil(png) && png.writeToFileAtomically(argv[0], true)) return JSON.stringify({ kind: "image" });
  const text = board.stringForType($.NSPasteboardTypeString);
  return JSON.stringify(nil(text) ? null : { kind: "text", text: ObjC.unwrap(text) });
}`;

export function macClipboard(run: Run = runCommand): Clipboard {
  return {
    async read() {
      const dir = mkdtempSync(join(tmpdir(), 'musher-clipboard-'));
      const png = join(dir, 'clipboard.png');
      try {
        const done = await run(['osascript', '-l', 'JavaScript', '-e', MAC_SCRIPT, png], TIMEOUT_MS);
        if (done.code !== 0) throw new Error(`osascript: ${done.stderr.trim() || `код ${done.code}`}`);
        const content = JSON.parse(done.stdout.toString('utf8').trim() || 'null') as
          ClipboardContent | { kind: 'image' };
        if (content?.kind === 'image') return { kind: 'image', png: readFileSync(png) };
        return content;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

/** A clipboard tool of Linux: how it lists the types on the clipboard, how it gives one. */
interface Tool {
  types: readonly string[];
  read(type: string): readonly string[];
}

const TOOLS: readonly Tool[] = [
  { types: ['wl-paste', '--list-types'], read: (type) => ['wl-paste', '--no-newline', '--type', type] },
  {
    types: ['xclip', '-selection', 'clipboard', '-t', 'TARGETS', '-o'],
    read: (type) => ['xclip', '-selection', 'clipboard', '-t', type, '-o'],
  },
];

const TEXT_TYPES = ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain', 'STRING'];

/** `wl-paste`, else (not installed, no Wayland) `xclip`. */
export function linuxClipboard(run: Run = runCommand): Clipboard {
  return {
    async read() {
      let found = false;
      for (const tool of TOOLS) {
        const listed = await run(tool.types, TIMEOUT_MS);
        if (listed.code === 127) continue;
        found = true;
        if (listed.code !== 0) continue; // no Wayland, no X, an empty clipboard
        const types = listed.stdout
          .toString('utf8')
          .split('\n')
          .map((t) => t.trim());
        const give = async (type: string) => (await run(tool.read(type), TIMEOUT_MS)).stdout;
        if (types.includes('text/uri-list')) {
          const paths = filePaths((await give('text/uri-list')).toString('utf8'));
          if (paths.length) return { kind: 'files', paths };
        }
        if (types.includes('image/png')) return { kind: 'image', png: await give('image/png') };
        const text = TEXT_TYPES.find((type) => types.includes(type));
        return text === undefined ? null : { kind: 'text', text: (await give(text)).toString('utf8') };
      }
      if (!found) throw new Error('нужен wl-paste (Wayland) или xclip (X11)');
      return null;
    },
  };
}

/** The local files of a `text/uri-list`. */
function filePaths(list: string): string[] {
  return list
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('file://'))
    .map((url) => fileURLToPath(url));
}

/** `argv` run, stdin closed; killed after `timeoutMs`. */
const runCommand: Run = async (argv, timeoutMs) => {
  const [command = '', ...args] = argv;
  const done = await runProcess(command, args, { output: 'split', timeoutMs });
  if (done.error) return { code: 127, stdout: Buffer.alloc(0), stderr: done.error.message };
  return { code: done.code ?? 1, stdout: done.stdout, stderr: done.stderr.toString('utf8') };
};
