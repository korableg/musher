import { expect, test } from 'bun:test';
import { CommandOutput } from '../src/core/events.ts';
import { runProcess, type OutputStream } from '../src/core/process.ts';
import { execHost } from '../src/engine/exec.ts';
import { MASK, Redactor } from '../src/engine/redact.ts';

const opts = { cwd: process.cwd(), env: {}, timeout: 5 };

test('process callbacks preserve both capture modes and identify the pipes', async () => {
  for (const output of ['merged', 'split'] as const) {
    const chunks: { stream: OutputStream; chunk: Buffer }[] = [];
    const result = await runProcess('/bin/sh', ['-c', 'printf out; printf err >&2'], {
      output,
      onOutput: (stream, chunk) => chunks.push({ stream, chunk }),
    });
    expect(result.code).toBe(0);
    for (const stream of ['stdout', 'stderr'] as const) {
      const captured = Buffer.concat(chunks.filter((c) => c.stream === stream).map((c) => c.chunk));
      expect(captured.toString()).toBe(stream === 'stdout' ? 'out' : 'err');
      if (output === 'split') expect(result[stream]).toEqual(captured);
    }
    if (output === 'merged') expect(result.output).toEqual(Buffer.concat(chunks.map((c) => c.chunk)));
  }
});

test('exec streams complete lines before exit, including output from an aborted command', async () => {
  const controller = new AbortController();
  const reason = new Error('stop after first line');
  const lines: string[] = [];
  const running = execHost(['/bin/sh', '-c', 'printf "ready\\n"; sleep 30'], {
    ...opts,
    signal: controller.signal,
    onOutput: (stream, text) => {
      expect(stream).toBe('stdout');
      lines.push(text);
      controller.abort(reason);
    },
  });
  await expect(running).rejects.toBe(reason);
  expect(lines).toEqual(['ready']);
});

test('split UTF-8, ANSI and secrets are assembled before redaction; blank and final lines survive', async () => {
  const redactor = new Redactor(['private-secret-value']);
  const events: CommandOutput[] = [];
  const script = `
    const { writeSync } = require('node:fs');
    const bytes = Buffer.from('\u001b[32mTOKEN=private-secret-value café\u001b[0m\\r\\n\\n');
    for (const byte of bytes) {
      writeSync(1, Buffer.from([byte]));
      await Bun.sleep(2);
    }
    writeSync(2, 'last error');
    process.exitCode = 3;
  `;
  const result = await execHost([process.execPath, '-e', script], {
    ...opts,
    onOutput: (stream, text) => events.push(redactor.event(new CommandOutput('test', stream, text))),
  });
  expect(events).toEqual([
    new CommandOutput('test', 'stdout', `TOKEN=${MASK} café`),
    new CommandOutput('test', 'stdout', ''),
    new CommandOutput('test', 'stderr', 'last error'),
  ]);
  expect(result).toEqual({ output: 'TOKEN=private-secret-value café\r\n\nlast error', exit_code: 3 });
});

test('timeout flushes an unterminated stderr line and keeps the failure tail', async () => {
  const lines: string[] = [];
  await expect(
    execHost(['/bin/sh', '-c', 'printf trouble >&2; sleep 30'], {
      ...opts,
      timeout: 0.2,
      onOutput: (stream, text) => lines.push(`${stream}: ${text}`),
    }),
  ).rejects.toThrow('timed out after 0.2s: trouble');
  expect(lines).toEqual(['stderr: trouble']);
});
