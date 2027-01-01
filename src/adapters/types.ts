import type { Model } from '../config.ts';

export type Protocol = 'messages' | 'responses';

/** What an adapter needs to know about one attempt, beyond the model. */
export interface AttemptContext {
  protocol: Protocol;
  stream: boolean;
  /** Headers the client sent; an adapter may forward selected protocol headers (never credentials). */
  clientHeaders: Record<string, unknown>;
  /** anthropic-beta value planned by the Gateway (thinking compatibility), if any. */
  beta?: string;
  signal: AbortSignal;
}

/** The upstream target for one attempt. `credential` is kept for the 401 hook, never logged. */
export interface UpstreamTarget { url: string; headers: Record<string, string>; credential?: string }

/**
 * A model provider. The Gateway speaks the native Messages and Responses protocols end to end
 * (validation, thinking compatibility, streaming, usage observation); an adapter only decides where
 * an attempt goes and how it authenticates. A provider speaking another wire format needs its own
 * translation layer first and is out of scope for this interface.
 */
export interface ProviderAdapter {
  readonly id: string;
  readonly protocols: readonly Protocol[];
  target(model: Model, attempt: AttemptContext): Promise<UpstreamTarget>;
  /** Called when the upstream answered 401 with this target, e.g. to drop a cached token. */
  rejected?(model: Model, target: UpstreamTarget): void;
}
