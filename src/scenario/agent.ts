/** A scenario's agent as its call sends it (the protocol's `Agent`), made the `AgentSpec` musher runs. */

import { specOf, type AgentSpec, type Effort, type ProviderName } from '../flow/agent.ts';
import { Provider, Effort as WireEffort, type Agent } from './protocol.ts';

/** An agent musher won't run: why (the node fails before any agent of the action starts). */
export class AgentRefused extends Error {
  override name = 'AgentRefused';
}

const PROVIDERS: Partial<Record<Provider, ProviderName>> = {
  [Provider.ANTHROPIC]: 'anthropic',
  [Provider.OPENAI]: 'openai',
};

const EFFORTS: Partial<Record<WireEffort, Effort>> = {
  [WireEffort.MINIMAL]: 'minimal',
  [WireEffort.LOW]: 'low',
  [WireEffort.MEDIUM]: 'medium',
  [WireEffort.HIGH]: 'high',
  [WireEffort.XHIGH]: 'xhigh',
  [WireEffort.MAX]: 'max',
};

/** A scenario's agent as its call sends it; one without a provider is refused (`AgentRefused`). */
export function agentOf(agent: Agent): AgentSpec {
  const provider = PROVIDERS[agent.provider];
  if (provider === undefined) throw new AgentRefused(`agent ${JSON.stringify(agent.name)}: no provider`);
  return specOf(agent.name, agent.definition, {
    provider,
    model: agent.model,
    effort: EFFORTS[agent.effort] ?? null,
    timeout: agent.timeout ?? null,
    sandbox: agent.readOnly ? 'read' : 'write',
  });
}
