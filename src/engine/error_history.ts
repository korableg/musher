import type { ProviderFailureInfo } from '../provider/failure.ts';
import type { RunRef } from './runs.ts';
import type { FailureCategory, JournalEntry } from './store.ts';

export interface ErrorAttempt {
  ts: string;
  kind: 'failed' | 'retry';
  details?: ProviderFailureInfo;
  resumed_at?: string;
}

export interface ErrorGroup {
  node: string | null;
  category: FailureCategory;
  error: string;
  attempts: ErrorAttempt[];
  state: 'unresolved' | 'recovered' | 'skipped';
  finished_at?: string;
}

export interface ErrorReport {
  id: string;
  key: string | null;
  errors: ErrorGroup[];
  outcomes?: { node: string | null; ts: string; outcome: string; skipped: boolean }[];
}

export interface ErrorOptions {
  run?: RunRef;
  limit?: number;
  unresolved?: boolean;
  outcomes?: boolean;
}

export const HISTORY_KINDS = ['failed', 'retry', 'resumed', 'checkpoint'] as const;

export function errorHistory(entries: JournalEntry[], outcomes?: ErrorReport['outcomes']): ErrorGroup[] {
  const groups: ErrorGroup[] = [];
  const pending = new Map<string, ErrorGroup>();
  let last: ErrorAttempt | undefined;
  for (const { node, body, ts } of entries) {
    switch (body.kind) {
      case 'retry':
      case 'failed': {
        const error = body.kind === 'failed' ? body.error : body.details.reason;
        const category = body.kind === 'failed' ? (body.category ?? 'unknown') : 'provider';
        const key = JSON.stringify([node, category, body.details?.reason ?? error, body.details?.provider]);
        let group = pending.get(key);
        if (!group) {
          group = { node, category, error, attempts: [], state: 'unresolved' };
          groups.push(group);
          pending.set(key, group);
        }
        last = { ts, kind: body.kind, details: body.details };
        group.attempts.push(last);
        break;
      }
      case 'resumed':
        if (body.from === 'failed' && last?.kind === 'failed') last.resumed_at = ts;
        last = undefined;
        break;
      case 'checkpoint':
        outcomes?.push({ node, ts, outcome: body.outcome, skipped: body.skipped });
        for (const [key, group] of pending) {
          if (group.node !== node) continue;
          group.state = body.skipped ? 'skipped' : 'recovered';
          group.finished_at = ts;
          pending.delete(key);
        }
        last = undefined;
        break;
    }
  }
  return groups;
}
