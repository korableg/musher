import type { AgentRun, Launch } from '../provider/base.ts';

export type { RuntimeEnvironment } from '../core/runtime_environment.ts';

export interface RuntimeRun {
  id: string;
  stateDir: string;
  repo: string;
  workspaces?: readonly string[];
}

export interface RuntimeExtra {
  shared?: readonly string[];
  readonly?: readonly string[];
  env?: Readonly<Record<string, string>>;
}

export interface PreparedRun {
  readonly launch: Launch;
  readonly instructions: string;
  readonly skillPlugin?: string;
}

export interface AgentRuntime {
  start(): Promise<void>;
  prepare(run: AgentRun, extra?: RuntimeExtra): Promise<PreparedRun>;
  command(cwd: string, env: Readonly<Record<string, string>>, signal: AbortSignal): Promise<Launch>;
  stop(): Promise<void>;
}
