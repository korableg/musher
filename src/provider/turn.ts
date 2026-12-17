import { errorMessage } from '../core/errors.ts';
import type { AgentEvent } from '../core/events.ts';
import { ProcessLog, type LogOutcome } from '../core/process_log.ts';
import type { ProcessTermination } from '../core/process.ts';
import { deferred, EventQueue } from '../core/queue.ts';
import { AgentRunError, type AgentResult, type AgentRun, type AgentSession } from './base.ts';
import { ProviderFailure } from './failure.ts';

export const DRAIN_SECONDS = 60;

export interface TurnProcess {
  readonly interruptMethod: string;
  work(): Promise<AgentResult>;
  interrupt(): Promise<unknown>;
  close(force: boolean): void | Promise<void>;
}

interface TurnOptions {
  logPath: string | null;
  runId: string | null;
  redact: (text: string) => string;
  drain: number;
}

export function turnLog(run: AgentRun, options: TurnOptions): ProcessLog {
  return new ProcessLog(
    options.logPath,
    run.label,
    run.spec.provider,
    { runId: options.runId, node: run.node },
    options.redact,
  );
}

/** One deadline for the entire call and, independently, one for the entire interruption, including its RPC. */
export class TurnControl {
  readonly events = new EventQueue<AgentEvent>();
  readonly sessionId = deferred<string>();
  readonly log: ProcessLog;
  termination: ProcessTermination = {};
  interrupted = false;
  private readonly stopped = deferred<never>();
  private readonly ended = deferred<void>();
  private drainTimer?: NodeJS.Timeout;
  private settled = false;

  constructor(
    private readonly run: AgentRun,
    private readonly options: TurnOptions,
  ) {
    this.log = turnLog(run, options);
  }

  start(process: TurnProcess): AgentSession {
    const result = this.execute(process);
    result.catch(() => undefined);
    return {
      events: this.events,
      sessionId: this.sessionId.promise,
      result,
      interrupt: async () => {
        if (this.settled) return;
        if (!this.interrupted) {
          this.interrupted = true;
          const { drain } = this.options;
          this.drainTimer = setTimeout(() => {
            const reason = `the turn didn't stop within ${drain}s of ${process.interruptMethod}`;
            this.stopped.reject(new AgentRunError(this.run.label, reason));
          }, drain * 1000);
          // The acknowledgement alone does not end a turn. A lost acknowledgement must not hold up the result.
          void process.interrupt().catch(() => undefined);
        }
        await this.ended.promise;
      },
    };
  }

  private async execute(process: TurnProcess): Promise<AgentResult> {
    const { run, log } = this;
    const { signal, label, spec } = run;
    const started = performance.now();
    const abortReason = () => {
      const reason = signal.reason;
      const detail = reason instanceof Error && reason.name !== 'AbortError' ? reason.message : 'aborted';
      return new AgentRunError(label, detail);
    };
    const abort = () => this.stopped.reject(abortReason());
    let timer: NodeJS.Timeout | undefined;
    let outcome: LogOutcome = 'failed';
    let failure: ProviderFailure | undefined;
    log.write('agent invocation started', { attempt: run.attempt ?? 1 });
    try {
      if (signal.aborted) throw abortReason();
      signal.addEventListener('abort', abort, { once: true });
      if (spec.timeout !== null) {
        timer = setTimeout(() => {
          this.stopped.reject(new AgentRunError(label, `timed out after ${spec.timeout}s`));
        }, spec.timeout * 1000);
      }
      const result = await Promise.race([process.work(), this.stopped.promise]);
      outcome = this.interrupted || signal.aborted ? 'cancelled' : 'completed';
      return result;
    } catch (error) {
      if (signal.aborted) {
        outcome = 'cancelled';
        throw error;
      }
      failure = new ProviderFailure(run, error, log.phase, started, this.termination, this.options.redact);
      throw failure;
    } finally {
      this.settled = true;
      this.ended.resolve();
      clearTimeout(timer);
      clearTimeout(this.drainTimer);
      signal.removeEventListener('abort', abort);
      log.shutdown();
      try {
        await process.close(signal.aborted || outcome === 'failed');
      } catch (error) {
        log.write('agent shutdown failed', { level: 'error', reason: errorMessage(error) });
      } finally {
        this.sessionId.reject(new AgentRunError(label, 'the session never started'));
        this.events.close();
        log.finish(outcome, failure ? { details: failure.details } : {});
      }
    }
  }
}
