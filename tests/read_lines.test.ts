/** `readLines`: a stream's lines, split at `\n`, `\r\n` and `\r` but not at U+2028/U+2029, whatever the chunks. */

import { PassThrough } from 'node:stream';
import { expect, test } from 'bun:test';
import { readLines } from '../src/core/process.ts';

function collect(chunks: readonly Buffer[]): Promise<string[]> {
  const stream = new PassThrough();
  const lines: string[] = [];
  readLines(stream, (line) => lines.push(line));
  const done = new Promise<string[]>((resolve) => stream.once('end', () => setImmediate(() => resolve(lines))));
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  return done;
}

test('\\n, \\r\\n and a lone \\r end a line; U+2028 and U+2029 stay inside it', async () => {
  const text = 'a b c\n\r\nd\re\r\nlast';
  expect(await collect([Buffer.from(text)])).toEqual(['a b c', '', 'd', 'e', 'last']);
});

test('a character or a \\r\\n cut between chunks comes out whole', async () => {
  const bytes = Buffer.from('ж ё\r\nx\r\r\ny\n');
  const chunks = [...bytes].map((byte) => Buffer.from([byte])); // one byte a chunk
  expect(await collect(chunks)).toEqual(['ж ё', 'x', '', 'y']);
});
