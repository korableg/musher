/**
 * musher.yaml's supervisor as the agent musher runs (`supervisorSpec`): its `.md` read like any agent's
 * (`flow/agent.ts`), the provider, model, effort and limits from the yaml.
 */

import { readFileSync } from 'node:fs';
import { specOf, type AgentSpec } from '../flow/agent.ts';
import type { SupervisorConfig } from './model.ts';

export type { AgentSpec } from '../flow/agent.ts';

/** musher.yaml's supervisor: its `.md` read now; it only reads the repo. */
export function supervisorSpec(config: SupervisorConfig): AgentSpec {
  return specOf('supervisor', readFileSync(config.path, 'utf8'), {
    provider: config.provider,
    model: config.model,
    effort: config.effort ?? null,
    timeout: config.timeout ?? null,
    sandbox: 'read',
  });
}
