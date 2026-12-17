import { errorMessage } from '../core/errors.ts';
import type { RunEnding } from '../core/events.ts';
import type { Decision, FormRequest } from '../flow/form.ts';
import { NodeFailure, type Pause } from '../flow/node.ts';
import { GitError } from '../git/git.ts';
import { AgentRunError } from '../provider/base.ts';
import { providerFailureInfo } from '../provider/failure.ts';
import { ScenarioError } from '../scenario/session.ts';
import type { Checkpointed } from '../scenario/visit.ts';
import type { RunLease } from './lease.ts';
import type { SavedAsk } from './progress.ts';
import type { Redactor } from './redact.ts';
import { clip, TEXT_MAX } from './run_journal.ts';
import type { FailureCategory, JournalBody, JournalInit, Pending, RunStatus } from './store.ts';

/** Each transition checks ownership and commits state, replay data and journal before the executor emits events. */
export class RunLifecycle {
  constructor(
    private readonly lease: RunLease,
    private readonly redact: Redactor,
  ) {}

  resume(from: RunStatus, node: string, pending: Pending | null, decision: Decision | null): void {
    const { store, id } = this.lease;
    this.lease.write(() => {
      const journal: JournalInit[] = [];
      if (pending && decision) {
        this.redact.assertSafe([pending.form, decision]);
        store.setProgress(id, pending.node, pending.key, { form: pending.form, decision } satisfies SavedAsk);
        journal.push({ node: pending.node, body: formEntry(pending.form, decision) });
      }
      journal.push({ node, body: { kind: 'resumed', from } });
      store.updateRun(id, { status: 'running', waiting: null, error: null }, journal);
    });
  }

  completeStep(node: string, finished: Checkpointed, ending: RunEnding | null, sent: readonly string[]): string | null {
    return this.lease.write(() => {
      const { id, store } = this.lease;
      const run = store.getRun(id);
      const key = run?.key ?? null;
      const alias =
        finished.key && finished.key !== key && !store.aliasRuns(finished.key).includes(id) ? finished.key : null;
      const { next, view } = finished;
      const checkpointed: JournalBody = {
        kind: 'checkpoint',
        outcome: finished.outcome,
        skipped: finished.skipped,
        status: finished.ending ?? 'next',
        next: next?.node ?? null,
        key: finished.key !== null && finished.key !== key ? finished.key : null,
      };
      store.commit(
        id,
        node,
        finished.data,
        next,
        view,
        {
          key: finished.key ?? key,
          status: ending === null ? 'running' : 'done',
          ending,
          remarks: without(run?.remarks ?? [], sent),
        },
        [{ node, body: checkpointed }],
      );
      return alias;
    });
  }

  remark(node: string | null, text: string): void {
    const { store, id } = this.lease;
    this.lease.write(() => {
      const remarks = store.getRun(id)?.remarks ?? [];
      store.updateRun(id, { remarks: [...remarks, text] }, [
        { node, body: { kind: 'remark', text: clip(text, TEXT_MAX) } },
      ]);
    });
  }

  waitForForm(node: string, pause: Pause): void {
    const waiting = { node, key: pause.key, form: pause.form };
    const { store, id } = this.lease;
    this.lease.write(() => {
      store.setProgress(id, node, pause.key, { form: pause.form } satisfies SavedAsk);
      store.updateRun(id, { status: 'waiting', waiting });
    });
  }

  interrupt(): void {
    this.lease.write(() => this.lease.store.updateRun(this.lease.id, { status: 'interrupted' }));
  }

  fail(node: string, failure: unknown): string {
    const named = failure instanceof AgentRunError && failure.agent === node;
    const error = this.redact.text(named ? failure.message : `${node}: ${errorMessage(failure)}`);
    const details = providerFailureInfo(failure);
    const body = this.redact.journal({
      kind: 'failed',
      error: clip(error, TEXT_MAX),
      category: details ? 'provider' : failureCategory(failure),
      ...(details && { details: { ...details, reason: clip(this.redact.text(details.reason), TEXT_MAX) } }),
    });
    this.lease.write(() => this.lease.store.updateRun(this.lease.id, { status: 'failed', error }, [{ node, body }]));
    return error;
  }
}

export function failureCategory(error: unknown): FailureCategory {
  if (error instanceof Error && 'code' in error && String(error.code).startsWith('SQLITE_')) return 'storage';
  if (error instanceof GitError) return 'git';
  if (error instanceof AgentRunError) return 'provider';
  if (error instanceof ScenarioError) return 'scenario';
  if (error instanceof NodeFailure) return 'runtime';
  return 'unknown';
}

/** `list` without one of each of `taken` (a remark said twice is two). */
function without(list: readonly string[], taken: readonly string[]): string[] {
  const left = [...list];
  for (const text of taken) {
    const at = left.indexOf(text);
    if (at >= 0) left.splice(at, 1);
  }
  return left;
}

/** The form's decision in the journal: an answer by its option's text. */
function formEntry(form: FormRequest, decision: Decision): JournalBody {
  return {
    kind: 'form',
    title: form.title,
    choice: decision.choice,
    comment: decision.comment === null ? null : clip(decision.comment, TEXT_MAX),
    answers: decision.answers.map((a, i) =>
      'option' in a ? (form.questions[i]?.options[a.option] ?? `option ${a.option}`) : clip(a.text, TEXT_MAX),
    ),
    values: decision.values,
  };
}
