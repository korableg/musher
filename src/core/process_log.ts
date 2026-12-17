import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { logLine } from './log_line.ts';

export interface LogScope {
  runId?: string | null;
  node?: string | null;
}

export type LogOutcome = 'completed' | 'cancelled' | 'failed';

export class ProcessLog {
  readonly invocationId = randomUUID();
  phase = 'start';
  private hubReported = false;
  private shutdownStarted = false;

  constructor(
    private readonly path: string | null,
    private readonly label: string,
    private readonly source: string,
    private readonly scope: LogScope | (() => LogScope) = {},
    private readonly redact: (text: string) => string = (text) => text,
  ) {}

  write(text: string, fields: Record<string, unknown> = {}): void {
    if (this.path === null) return;
    try {
      const scope = typeof this.scope === 'function' ? this.scope() : this.scope;
      const metadata = {
        run_id: scope.runId ?? null,
        invocation_id: this.invocationId,
        node: scope.node ?? null,
        source: this.source,
        phase: this.phase,
        level: 'info',
        ...fields,
      };
      const encoded = JSON.stringify(metadata, (_key, value: unknown) =>
        typeof value === 'string' ? this.redact(value) : value,
      );
      const line = this.redact(`[${this.label}] ${this.redact(text).replace(/[\r\n]/g, ' ')}\t${encoded}`);
      appendFileSync(this.path, `${logLine(line)}\n`);
    } catch {
      // Diagnostics must not change an agent's result.
    }
  }

  stderr(line: string): void {
    const clean = Bun.stripANSI(line).trimEnd();
    const expected = this.shutdownStarted && /^error: context canceled\s*$/i.test(clean);
    const hub = clean.includes('docker hub refresh lock held by another process');
    const auth = clean.includes('token_expired');
    const error = /\b(?:ERROR|fatal|panic)\b|^error:/i.test(clean);
    this.write(expected ? `expected shutdown cancellation: ${clean}` : clean, {
      level: expected ? 'info' : hub || auth ? 'warning' : error ? 'error' : 'diagnostic',
      ...(expected ? { code: 'expected_shutdown_cancellation' } : {}),
      ...(hub ? { source: 'sbx', code: 'sbx_hub_refresh_lock' } : {}),
      ...(auth ? { code: 'auth_token_expired', verification: 'see invocation outcome' } : {}),
    });
    if (hub && !this.hubReported) {
      this.hubReported = true;
      this.write(
        'sbx reported Docker Hub refresh contention; this warning alone does not determine the command result. ' +
          'If it repeats, collect sbx version and sbx diagnose output for Docker Sandboxes support; agent parallelism is unchanged.',
        { source: 'sbx', level: 'warning', code: 'sbx_hub_refresh_help' },
      );
    }
  }

  finish(outcome: LogOutcome, fields: Record<string, unknown> = {}): void {
    this.phase = 'finish';
    this.write(outcome, { ...fields, outcome, level: outcome === 'failed' ? 'error' : 'info' });
  }

  shutdown(): void {
    this.shutdownStarted = true;
    this.phase = 'shutdown';
  }
}
