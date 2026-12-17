import { errorMessage } from '../core/errors.ts';
import type { ProcessTermination } from '../core/process.ts';
import { AgentRunError, type AgentRun } from './base.ts';

export interface ProviderFailureInfo {
  provider: string;
  phase: string;
  attempt: number;
  exit_code: number | null;
  signal: string | null;
  reason: string;
  duration_ms: number;
}

export class ProviderFailure extends AgentRunError {
  readonly details: ProviderFailureInfo;
  readonly retryable: boolean;

  constructor(
    run: AgentRun,
    error: unknown,
    phase: string,
    start: number,
    termination: ProcessTermination,
    redact: (text: string) => string,
  ) {
    const reason = redact(error instanceof AgentRunError ? error.detail : errorMessage(error));
    super(run.label, reason);
    this.details = {
      provider: run.spec.provider,
      phase: termination.spawnError ? 'spawn' : phase,
      attempt: run.attempt ?? 1,
      exit_code: termination.code ?? null,
      signal: termination.signal ?? null,
      reason: reason.slice(0, 4000),
      duration_ms: Math.round(performance.now() - start),
    };
    this.retryable =
      (!run.turn || run.turn.kind === 'task') &&
      !run.signal.aborted &&
      ['EAGAIN', 'EMFILE', 'ENFILE'].includes(termination.spawnError ?? '');
  }
}

export function providerFailureInfo(error: unknown): ProviderFailureInfo | undefined {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof ProviderFailure) return error.details;
    seen.add(error);
    error = error.cause;
  }
  return undefined;
}
