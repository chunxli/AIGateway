import type { Model } from '../config.ts';
import type { ProviderAdapter } from './types.ts';

export type { AttemptContext, ProviderAdapter, Protocol, UpstreamTarget } from './types.ts';
export { foundryAdapter } from './foundry.ts';

/** Adapters by provider id. Configured models are checked against it when the Gateway is created. */
export class AdapterRegistry {
  private readonly byId = new Map<string, ProviderAdapter>();
  constructor(adapters: readonly ProviderAdapter[]) {
    for (const a of adapters) {
      if (this.byId.has(a.id)) throw new Error(`Duplicate provider adapter "${a.id}"`);
      this.byId.set(a.id, a);
    }
  }
  get(model: Pick<Model, 'id' | 'provider' | 'protocol'>): ProviderAdapter {
    const adapter = this.byId.get(model.provider);
    if (!adapter) throw new Error(`Model "${model.id}" uses provider "${model.provider}", which has no adapter`);
    if (!adapter.protocols.includes(model.protocol)) throw new Error(`Provider "${model.provider}" does not support the ${model.protocol} protocol used by model "${model.id}"`);
    return adapter;
  }
  /** Fails startup on a misconfigured model instead of at its first request. */
  check(models: readonly Pick<Model, 'id' | 'provider' | 'protocol'>[]): void { for (const m of models) this.get(m); }
  ids(): string[] { return [...this.byId.keys()]; }
}
