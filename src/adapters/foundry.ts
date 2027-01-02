import type { Model } from '../config.ts';
import type { AttemptContext, ProviderAdapter, UpstreamTarget } from './types.ts';

export interface FoundryOptions {
  /** Bearer value for the model's scope; undefined sends no Authorization (mock upstream). */
  authorize(model: Model, signal: AbortSignal): Promise<string | undefined>;
  rejected?(model: Model, authorization: string | undefined): void;
}

/**
 * Azure AI Foundry: Claude through the Anthropic Messages API and OpenAI models through the
 * Responses API, at the model's configured endpoint, with an Entra token for the model's scope.
 * Where the token comes from (Azure CLI, browser sign-in, managed identity) is the caller's choice.
 */
export function foundryAdapter(options: FoundryOptions): ProviderAdapter {
  return {
    id: 'foundry',
    protocols: ['messages', 'responses', 'images', 'speech', 'transcription', 'video'],
    async target(model: Model, attempt: AttemptContext): Promise<UpstreamTarget> {
      const authorization = await options.authorize(model, attempt.signal);
      const headers: Record<string, string> = { 'content-type': 'application/json', accept: attempt.stream ? 'text/event-stream' : 'application/json' };
      if (authorization) headers.authorization = authorization;
      if (attempt.protocol === 'messages') {
        const version = attempt.clientHeaders['anthropic-version'];
        headers['anthropic-version'] = typeof version === 'string' ? version : '2023-06-01';
        if (attempt.beta) headers['anthropic-beta'] = attempt.beta;
      }
      return { url: model.endpoint, headers, ...(authorization ? { credential: authorization } : {}) };
    },
    rejected(model, target) { options.rejected?.(model, target.credential); },
  };
}
