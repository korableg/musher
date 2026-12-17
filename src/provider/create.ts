/** A provider by its name, built from its `providers.<name>` section of musher.yaml (or its defaults). */

import type { ProviderName, ProvidersSettings } from '../config/model.ts';
import type { AgentProvider } from './base.ts';

const PROVIDERS: readonly ProviderName[] = ['anthropic', 'openai'];

/** What a provider's constructor gets besides its `providers.<name>` section. */
export interface ProviderOptions {
  runId?: string | null;
  redact?: (text: string) => string;
  logPath?: string | null; // the provider's own output (a CLI's stderr), not the terminal
  maxBlockLines?: number | null; // a streamed text/thinking block is cut to this many lines; null: whole
}

/** Imported on first use: a run whose agents are all on one provider never loads the other one's SDK. */
export async function createProvider(
  name: string,
  config: ProvidersSettings,
  opts: ProviderOptions = {},
): Promise<AgentProvider> {
  if (name === 'anthropic') {
    const { AnthropicProvider } = await import('./anthropic/index.ts');
    return new AnthropicProvider(config.anthropic, opts);
  }
  if (name === 'openai') {
    const { OpenAIProvider } = await import('./openai/index.ts');
    return new OpenAIProvider(config.openai, opts);
  }
  throw new Error(`unknown provider ${JSON.stringify(name)}; known: ${PROVIDERS.join(', ')}`);
}
