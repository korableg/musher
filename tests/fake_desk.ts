/** The engine's attachments as the terminal's inputs use them (`Desk`), and a clipboard holding what it is given. */

import { basename } from 'node:path';
import type { Clipboard, ClipboardContent } from '../src/cli/clipboard.ts';
import type { Desk } from '../src/cli/compose.ts';
import type { Attachment } from '../src/core/attachments.ts';
import type { AttachSource } from '../src/engine/attachments.ts';

/** Attaches anything (a name starting `broken` is refused); ids `att-00000001`, … in order; what was forgotten recorded. */
export class FakeDesk implements Desk {
  readonly made: Attachment[] = [];
  readonly forgotten: string[] = [];

  attach(source: AttachSource): Attachment {
    const name = 'path' in source ? basename(source.path) : source.name;
    if (name.startsWith('broken')) throw new Error(`вложение: ${name} не читается`);
    const image = /\.(png|jpe?g)$/.test(name);
    const id = `att-${String(this.made.length + 1).padStart(8, '0')}`;
    const made: Attachment = {
      id,
      run: null,
      kind: image ? 'image' : 'file',
      name,
      mime: '',
      path: `/state/${id}-${name}`,
      size: 1234,
      width: image ? 652 : null,
      height: image ? 408 : null,
      created: '',
    };
    this.made.push(made);
    return made;
  }

  attachment(id: string): Attachment | undefined {
    return this.made.find((a) => a.id === id);
  }

  forget(id: string): boolean {
    this.forgotten.push(id);
    return true;
  }
}

/** One of `contents` a read, in order (an `Error` rejects); then nothing. */
export function fakeClipboard(...contents: (ClipboardContent | Error)[]): Clipboard {
  return {
    read: async () => {
      const next = contents.shift() ?? null;
      if (next instanceof Error) throw next;
      return next;
    },
  };
}
