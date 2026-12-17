/**
 * Files the developer gives a run beside their text: a screenshot pasted, a file dropped into the terminal. In text an
 * attachment is a token, `[attachment:att-1a2b3c4d]` — every way text reaches a run (the task, a form's answer, a
 * message to the agents) stays a string with the tokens in it. The engine keeps the files and gives an agent the ones
 * its prompt names (`engine/attachments.ts`); a client shows a token masked: `[image #1]`, `[file: report.pdf]`.
 */

/** An image the providers take as one (Claude's image block, Codex's `localImage`), else a file the agent reads. */
export type AttachmentKind = 'image' | 'file';

export interface Attachment {
  id: string; // att-<8 hex>
  run: string | null; // the run whose agent got it first; null — given to no run yet
  kind: AttachmentKind;
  name: string; // the file's own name, without its directories
  mime: string;
  path: string; // the engine's copy
  size: number; // bytes
  width: number | null; // an image's pixels, when its header tells
  height: number | null;
  created: string;
}

/** An attachment by its id; undefined — no such one. */
export type FindAttachment = (id: string) => Attachment | undefined;

/** The text as it comes: plain text and tokens. */
type Part = { text: string } | { id: string; token: string };

const TOKEN = /\[attachment:(att-[0-9a-f]{8})\]/g;

export function tokenOf(id: string): string {
  return `[attachment:${id}]`;
}

export function parts(text: string): Part[] {
  const out: Part[] = [];
  let at = 0;
  for (const match of text.matchAll(TOKEN)) {
    if (match.index > at) out.push({ text: text.slice(at, match.index) });
    out.push({ id: match[1] ?? '', token: match[0] });
    at = match.index + match[0].length;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}

/** The ids of the text's tokens, each once, in the order they come. */
export function tokenIds(text: string): string[] {
  return [...new Set(parts(text).flatMap((part) => ('id' in part ? [part.id] : [])))];
}

/** How a client shows each known token of the text: `[image #n]` (the images numbered as they come), `[file: name]`. */
export function masks(text: string, find: FindAttachment): Map<string, string> {
  const shown = new Map<string, string>();
  let images = 0;
  for (const id of tokenIds(text)) {
    const attachment = find(id);
    if (attachment === undefined) continue;
    shown.set(id, attachment.kind === 'image' ? `[image #${++images}]` : `[file: ${attachment.name}]`);
  }
  return shown;
}

/** The text with its known tokens masked; an unknown one stays as it is. */
export function masked(text: string, find: FindAttachment): string {
  const shown = masks(text, find);
  return parts(text)
    .map((part) => ('id' in part ? (shown.get(part.id) ?? part.token) : part.text))
    .join('');
}
