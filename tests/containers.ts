/** Fixtures for the runtime tests: agent specs and runs, a recorded sbx client. */

import type { AgentSpec } from '../src/config/agents.ts';
import type { AgentRun } from '../src/provider/base.ts';
import type { SbxCall } from '../src/runtime/sbx.ts';

export function agentSpec(sandbox: 'read' | 'write' = 'read', changes: Partial<AgentSpec> = {}): AgentSpec {
  return {
    name: 'coder',
    description: '',
    prompt: 'Code.',
    provider: 'anthropic',
    model: 'm',
    tools: [],
    effort: null,
    timeout: null,
    sandbox,
    ...changes,
  };
}

export function agentRun(spec: AgentSpec, cwd: string, label = spec.name): AgentRun {
  return {
    spec,
    prompt: 'p',
    cwd,
    label,
    resume: null,
    node: null,
    output: null,
    signal: new AbortController().signal,
    instructions: '',
    launch: null,
  };
}

/** The runtime's `sbx` invocations, answered from `answers` (by first argument). */
export function recorder(): {
  call: SbxCall;
  calls: string[][];
  answers: Record<string, { code: number; out: string }>;
} {
  const calls: string[][] = [];
  const answers: Record<string, { code: number; out: string }> = {};
  const call: SbxCall = async (args) => {
    calls.push([...args]);
    return answers[args[0] ?? ''] ?? { code: 0, out: '' };
  };
  return { call, calls, answers };
}
