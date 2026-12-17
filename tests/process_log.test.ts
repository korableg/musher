import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { ProcessLog } from '../src/core/process_log.ts';
import { tempDir } from './toy.ts';

function records(path: string): { text: string; fields: Record<string, unknown> }[] {
  return readFileSync(path, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => {
      const at = line.lastIndexOf('\t');
      return { text: line.slice(0, at), fields: JSON.parse(line.slice(at + 1)) as Record<string, unknown> };
    });
}

test('cancellation is expected only after deliberate shutdown; other stderr remains visible', () => {
  const path = join(tempDir(), 'agents.log');
  const log = new ProcessLog(path, 'review', 'openai', { runId: 'run-1', node: 'quality' });
  log.phase = 'work';
  log.stderr('error: context canceled');
  log.shutdown();
  log.stderr('error: context canceled');
  log.stderr('panic: broken pipe');
  log.finish('completed');
  const rows = records(path);
  expect(rows.map((row) => row.fields.level)).toEqual(['error', 'info', 'error', 'info']);
  expect(rows[1]?.fields.code).toBe('expected_shutdown_cancellation');
  expect(rows[2]?.text).toContain('panic: broken pipe');
  expect(rows[3]?.fields.outcome).toBe('completed');
  expect(new Set(rows.map((row) => row.fields.invocation_id)).size).toBe(1);
  expect(rows.every((row) => row.fields.run_id === 'run-1')).toBe(true);
});

test('parallel invocations stay separate and redact both message and structured metadata', () => {
  const path = join(tempDir(), 'agents.log');
  const secret = 'private"value';
  const redact = (text: string) => text.split(secret).join('<REDACTED>');
  const first = new ProcessLog(path, 'same-label', 'anthropic', { runId: 'first', node: secret }, redact);
  const second = new ProcessLog(path, 'same-label', 'anthropic', { runId: 'second' }, redact);
  first.write(secret);
  second.write('hello');
  const rows = records(path);
  expect(rows[0]?.fields.node).toBe('<REDACTED>');
  expect(rows[0]?.text).toContain('<REDACTED>');
  expect(rows[0]?.fields.invocation_id).not.toBe(rows[1]?.fields.invocation_id);
  expect(rows.map((row) => row.fields.run_id)).toEqual(['first', 'second']);
});

test('Hub warning is retained with its upstream source and one actionable hint per invocation', () => {
  const path = join(tempDir(), 'agents.log');
  const log = new ProcessLog(path, 'review', 'anthropic');
  const warning = 'WARN: docker hub refresh lock held by another process: context deadline exceeded';
  log.stderr(warning);
  log.stderr(warning);
  log.finish('completed');
  const rows = records(path);
  expect(rows.filter((row) => row.fields.code === 'sbx_hub_refresh_lock')).toHaveLength(2);
  expect(rows.filter((row) => row.fields.code === 'sbx_hub_refresh_help')).toHaveLength(1);
  expect(rows[0]?.text).toContain(warning);
  expect(rows[0]?.fields.source).toBe('sbx');
  expect(rows.at(-1)?.fields.outcome).toBe('completed');
});

test('unwritable diagnostic destination does not change the process result', () => {
  const log = new ProcessLog(join(tempDir(), 'missing', 'agents.log'), 'review', 'openai');
  expect(() => log.finish('completed')).not.toThrow();
});
