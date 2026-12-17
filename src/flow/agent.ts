/**
 * An agent as musher runs it (`AgentSpec`), whoever describes it: the scenario's call (`scenario/agent.ts`) or
 * musher.yaml's supervisor (`config/agents.ts`). The prompt and the tools come from the agent's `.md` text (its body
 * and frontmatter, `specOf`), the provider, model, effort and limits from the call or the yaml (the `.md`'s own
 * `model` is not used).
 */

import { z } from 'zod';

/** musher's scale; each provider maps it onto its own. */
export const Effort = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export type Effort = z.output<typeof Effort>;
export const ProviderName = z.enum(['anthropic', 'openai']);
export type ProviderName = z.output<typeof ProviderName>;
export const Access = z.enum(['read', 'write']);
export type Access = z.output<typeof Access>;

/** One agent: the prompt and tools from its `.md`, the rest from whoever sent it. */
export interface AgentSpec {
  name: string;
  description: string;
  prompt: string; // the `.md`'s body: the agent's role
  provider: ProviderName;
  model: string;
  tools: readonly string[];
  skills?: readonly string[];
  effort: Effort | null;
  timeout: number | null; // seconds per call
  sandbox: Access; // the repo in the agent's container
}

/** Frontmatter keys and the prompt body of an agent `.md`. */
export function parseAgent(text: string): { meta: Record<string, string>; body: string } {
  const meta: Record<string, string> = {};
  let body = text;
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3);
    const header = end < 0 ? text.slice(3) : text.slice(3, end);
    body = end < 0 ? '' : text.slice(end + 4);
    for (const line of header.trim().split('\n')) {
      const at = line.indexOf(':');
      if (at >= 0) meta[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
  }
  return { meta, body: body.trim() };
}

export const SkillId = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/** An agent from its `.md` text and the rest its sender gives. */
export function specOf(
  name: string,
  definition: string,
  rest: Pick<AgentSpec, 'provider' | 'model' | 'effort' | 'timeout' | 'sandbox'>,
): AgentSpec {
  const { meta, body } = parseAgent(definition);
  const tools = (meta.tools ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const skills = meta.skills?.trim() ? meta.skills.split(',').map((id) => id.trim()) : [];
  if (skills.some((id) => !SkillId.safeParse(id).success) || new Set(skills).size !== skills.length)
    throw new Error(`agent ${name}: skills must be distinct lowercase skill IDs separated by commas`);
  return {
    name,
    description: meta.description ?? '',
    prompt: body,
    tools,
    ...(skills.length > 0 && { skills }),
    ...rest,
  };
}
