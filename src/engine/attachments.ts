/**
 * The developer's attachments (`core/attachments.ts`) as the engine keeps them: each file copied into the state dir —
 * `<state dir>/attachments/_pending/<id>-<name>` until a run's agent gets it, then `attachments/<run>/…` — with its row
 * in the store. A client attaches through `Engine.attach` and puts the token into its text; the text then goes the
 * usual ways (the task, a form's answer, a message), the token in it.
 *
 * Tokens are resolved in one place, on their way into a provider: `withAttachments` (below the interventions, so a
 * dialog's turns get them too, and the supervisor's calls) swaps each token of the prompt for a line the agent reads
 * — `[image #1: shot.png, 652×408 → <path>]`, `[file: report.pdf → <path>]` — and gives the provider the attachments
 * (`AgentRun.attachments`): Claude gets the images as image blocks, Codex as `localImage`; the run's attachments dir
 * is mounted into its containers read-only at the same path (`Runners`). A pending attachment becomes the run's there;
 * one of another run, or gone, is `[attachment:<id> (missing)]` — the turn goes on.
 *
 * Only the developer's text names a file by its path: `[attachment:/abs/path]` in the task, a form's answer or a
 * message (`--jsonl`, the plain terminal, `run --attach`) is copied and swapped for its id token where the engine
 * takes the text (`claim`) — so the developer's own paths never reach the run's state, its events or a prompt, and a
 * path an agent writes is never read.
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join } from 'node:path';
import { imageSize } from 'image-size';
import { parts, tokenOf, type Attachment, type AttachmentKind } from '../core/attachments.ts';
import { errorMessage } from '../core/errors.ts';
import type { AgentProvider } from '../provider/base.ts';
import { FlowError } from './errors.ts';
import type { Store } from './store.ts';

const ATTACHMENTS_DIR = 'attachments';
/** Where an attachment waits until a run's agent gets it. */
export const PENDING = '_pending';

/** What is attached: a file on the host (copied), or bytes (the clipboard's image) under a name. */
export type AttachSource = { path: string } | { bytes: Uint8Array; name: string };

/** A path token: what the developer's text names by its path. */
const PATH_TOKEN = /\[attachment:(\/[^\]\n]+)\]/g;

export class Attachments {
  private made: string | null = null;

  constructor(
    private readonly stateDir: string,
    private readonly store: Store,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /** `<state dir>/attachments`, made on first use, symlinks resolved: a container's mount has the same path. */
  private get root(): string {
    if (this.made === null) {
      const root = join(this.stateDir, ATTACHMENTS_DIR);
      mkdirSync(root, { recursive: true });
      this.made = realpathSync(root);
    }
    return this.made;
  }

  /** The file copied in, given to no run yet; a path that isn't a readable file is refused (`FlowError`). */
  add(source: AttachSource): Attachment {
    const id = `att-${randomBytes(4).toString('hex')}`;
    const name = 'path' in source ? basename(source.path) : basename(source.name);
    const path = join(this.dir(PENDING), `${id}-${safe(name)}`);
    if ('path' in source) {
      const stat = statSync(source.path, { throwIfNoEntry: false });
      if (stat === undefined) throw new FlowError(`вложение: нет файла ${source.path}`);
      if (!stat.isFile()) throw new FlowError(`вложение: ${source.path} — не файл`);
      try {
        copyFileSync(source.path, path);
      } catch (error) {
        throw new FlowError(`вложение: ${source.path}: ${errorMessage(error)}`);
      }
    } else {
      writeFileSync(path, source.bytes);
    }
    const attachment: Attachment = {
      id,
      run: null,
      name,
      path,
      size: statSync(path).size,
      created: this.now(),
      ...sniff(path, name),
    };
    this.store.addAttachment(attachment);
    return attachment;
  }

  get(id: string): Attachment | undefined {
    return this.store.getAttachment(id);
  }

  /** The run's attachments, oldest first. */
  list(run: string): Attachment[] {
    return this.store.listAttachments(run);
  }

  /** A pending attachment dropped (its token left the developer's text unsent); a run's stays. False: none such. */
  forget(id: string): boolean {
    const attachment = this.store.getAttachment(id);
    if (attachment === undefined || attachment.run !== null) return false;
    rmSync(attachment.path, { force: true });
    this.store.deleteAttachment(id);
    return true;
  }

  /**
   * The attachment as the run has it: a pending one becomes the run's (its file moves in); undefined — none such,
   * another run's, or its file gone.
   */
  take(id: string, run: string): Attachment | undefined {
    const attachment = this.store.getAttachment(id);
    if (attachment === undefined || (attachment.run !== null && attachment.run !== run)) return undefined;
    if (attachment.run === run) return existsSync(attachment.path) ? attachment : undefined;
    const path = join(this.dir(run), basename(attachment.path));
    try {
      renameSync(attachment.path, path);
    } catch {
      return undefined; // its file is gone
    }
    this.store.moveAttachment(id, run, path);
    return { ...attachment, run, path };
  }

  /** The run's attachments dir (made): what its containers get read-only. */
  dir(run: string): string {
    const dir = join(this.root, run);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** The run's files gone (its rows go with the run). */
  drop(run: string): void {
    rmSync(join(this.stateDir, ATTACHMENTS_DIR, run), { recursive: true, force: true });
  }

  /** The developer's text with each path token (`[attachment:/abs/path]`) attached and swapped for its id token. */
  claim(text: string): string {
    return text.replace(PATH_TOKEN, (_token, path: string) => tokenOf(this.add({ path }).id));
  }
}

/**
 * The provider with the prompt's attachments resolved for the run: its tokens swapped for what the agent reads, the
 * attachments given on (`AgentRun.attachments`). Instructions are left as they are.
 */
export function withAttachments(provider: AgentProvider, shelf: Attachments, run: string): AgentProvider {
  return {
    start: (call) => {
      const resolved = resolve(call.prompt, (id) => shelf.take(id, run));
      return provider.start(resolved.prompt === call.prompt ? call : { ...call, ...resolved });
    },
  };
}

/** The prompt with its tokens as the agent reads them, and the attachments they name (each once, in their order). */
export function resolve(
  prompt: string,
  find: (id: string) => Attachment | undefined,
): { prompt: string; attachments: Attachment[] } {
  const found = new Map<string, Attachment | null>();
  let images = 0;
  const lines = new Map<string, string>();
  const text = parts(prompt)
    .map((part) => {
      if (!('id' in part)) return part.text;
      if (!found.has(part.id)) {
        const attachment = find(part.id) ?? null;
        found.set(part.id, attachment);
        const n = attachment?.kind === 'image' ? ++images : 0; // only images are numbered: the blocks after the text
        lines.set(part.id, attachment === null ? `[attachment:${part.id} (missing)]` : line(attachment, n));
      }
      return lines.get(part.id) ?? part.token;
    })
    .join('');
  return { prompt: text, attachments: [...found.values()].filter((a): a is Attachment => a !== null) };
}

/** What the agent reads in place of a token. */
function line(attachment: Attachment, n: number): string {
  if (attachment.kind === 'file') return `[file: ${attachment.name} → ${attachment.path}]`;
  const size =
    attachment.width !== null && attachment.height !== null ? `, ${attachment.width}×${attachment.height}` : '';
  return `[image #${n}: ${attachment.name}${size} → ${attachment.path}]`;
}

/** A name safe on any filesystem: letters, digits, `.`, `_`, `-`; the rest `_`. */
function safe(name: string): string {
  return (
    name
      .replace(/[^\p{L}\p{N}._-]+/gu, '_')
      .replace(/^[._]+/, '')
      .slice(-80) || 'file'
  );
}

const IMAGES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

const MIMES: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.log': 'text/plain',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.svg': 'image/svg+xml',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
};

/**
 * Whether the file is an image a provider takes (PNG, JPEG, GIF, WebP — by its bytes, not its name) and its size in
 * pixels as it is shown; anything else is a file, its type by its extension.
 */
function sniff(
  path: string,
  name: string,
): { kind: AttachmentKind; mime: string; width: number | null; height: number | null } {
  const head = Buffer.alloc(64 * 1024);
  const fd = openSync(path, 'r');
  let read: number;
  try {
    read = readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  const bytes = head.subarray(0, read);
  const format = imageFormat(bytes);
  if (format === null)
    return {
      kind: 'file',
      mime: MIMES[extname(name).toLowerCase()] ?? 'application/octet-stream',
      width: null,
      height: null,
    };
  const [width, height] = dimensions(bytes) ?? [null, null];
  return { kind: 'image', mime: IMAGES[format] ?? 'image/png', width, height };
}

function imageFormat(b: Buffer): string | null {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 10 && (b.toString('latin1', 0, 6) === 'GIF87a' || b.toString('latin1', 0, 6) === 'GIF89a'))
    return 'gif';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/**
 * An image's width and height as it is shown: a JPEG's EXIF orientation 5–8 turns it a quarter (a phone stores its
 * photo sideways), so they swap. Null when the header doesn't say — corrupt, or cut short by the read.
 */
function dimensions(head: Uint8Array): [number, number] | null {
  try {
    // A copy of exactly these bytes: image-size reads through the buffer behind a view, past the view's end.
    const { width, height, orientation = 1 } = imageSize(new Uint8Array(head));
    if (width <= 0 || height <= 0) return null;
    return orientation >= 5 && orientation <= 8 ? [height, width] : [width, height];
  } catch {
    return null;
  }
}
