import { expect, test } from 'bun:test';
import { errorHistory } from '../src/engine/error_history.ts';
import { Redactor } from '../src/engine/redact.ts';
import type { JournalBody, JournalEntry } from '../src/engine/store.ts';

function entry(seq: number, body: JournalBody, node = 'a'): JournalEntry {
  return { seq, node, body, ts: 'time-' + seq };
}

const failure = { kind: 'failed', error: 'boom' } as const;
const resume = { kind: 'resumed', from: 'failed' } as const;
const point = { kind: 'checkpoint', skipped: false, outcome: 'ok', next: 'a', status: 'next', key: null } as const;

test('only a matching checkpoint closes an incident, and a later visit starts another', () => {
  const first = [entry(1, failure), entry(2, resume), entry(3, failure), entry(4, point, 'other')];
  expect(errorHistory(first)).toMatchObject([
    { state: 'unresolved', attempts: [{ ts: 'time-1', resumed_at: 'time-2' }, { ts: 'time-3' }] },
  ]);
  const later = [entry(5, point), entry(6, failure), entry(7, { ...point, skipped: true })];
  const groups = errorHistory([...first, ...later]);
  expect(groups).toMatchObject([
    { state: 'recovered', finished_at: 'time-5' },
    { state: 'skipped', finished_at: 'time-7' },
  ]);
  expect(groups[0]?.attempts[1]).not.toHaveProperty('resumed_at');
});

test('provider retries are masked, grouped with the final failure and kept pending on resume', () => {
  const details = {
    provider: 'openai',
    reason: 'transient private-value',
    phase: 'spawn',
    attempt: 1,
    exit_code: null,
    signal: null,
    duration_ms: 2,
  };
  const mask = new Redactor(['private-value']);
  const retry = mask.journal({ kind: 'retry', details });
  const failed = mask.journal({ ...failure, category: 'provider', details: { ...details, attempt: 2 } });
  const groups = errorHistory([entry(1, retry), entry(2, failed), entry(3, resume)]);
  expect(JSON.stringify(groups)).not.toContain('private-value');
  expect(groups).toMatchObject([
    { category: 'provider', state: 'unresolved', attempts: [{ kind: 'retry' }, { kind: 'failed' }] },
  ]);
});
