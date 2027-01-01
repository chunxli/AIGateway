import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Config, Model } from './config.ts';
import { GatewayError } from './providers.ts';
import { SerialQueue, writeFileAtomic } from './atomic-file.ts';
import { fillFromCatalog, matchCatalog, type CatalogEntry, type CatalogFill, type CatalogValues } from './model-catalog.ts';

const flag = z.boolean().nullable();
const limit = z.number().int().positive().max(100_000_000).nullable();
const entrySchema = z.object({
  limits: z.object({ input: limit, output: limit }).strict(),
  capabilities: z.object({ tools: flag, vision: flag, reasoning: flag }).strict(),
}).strict();
type Entry = z.infer<typeof entrySchema>;
const fileSchema = z.object({ models: z.record(z.string(), entrySchema) }).strict();

/**
 * Operator-confirmed context limits and capabilities set from the Portal, kept in a local overlay so
 * the hand-written configuration is never rewritten. Values are entered or explicitly imported by the
 * user; nothing is guessed. Resetting restores the configuration file's values.
 * Values the configuration leaves unknown are filled from the published model catalog (official
 * documentation), recorded with their source; explicit configuration or Portal values always win.
 */
export class ModelOverrides {
  private readonly config: Config;
  private readonly path: string;
  private entries: Record<string, Entry> = {};
  private readonly serial = new SerialQueue();
  private readonly original = new Map<string, Entry>();
  private catalog: readonly CatalogEntry[];
  private readonly fills = new Map<string, CatalogFill>();
  constructor(config: Config, path: string, catalog: readonly CatalogEntry[] = []) { this.config = config; this.path = path; this.catalog = catalog; }
  static async load(config: Config, path: string, catalog: readonly CatalogEntry[] = []): Promise<ModelOverrides> {
    const o = new ModelOverrides(config, path, catalog);
    try { o.entries = fileSchema.parse(JSON.parse(await readFile(path, 'utf8'))).models; }
    catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; }
    for (const m of config.models) o.remember(m);
    for (const [id, entry] of Object.entries(o.entries)) { const m = config.models.find(x => x.id === id); if (m) apply(m, entry); }
    for (const m of config.models) if (!o.has(m.id)) o.fill(m);
    return o;
  }
  has(id: string): boolean { return id in this.entries; }
  /** Which fields were filled from the official catalog for a model, and from where. */
  catalogFill(id: string): CatalogFill | null { return this.fills.get(id) ?? null; }
  /** Replaces the catalog and recomputes catalog-filled values; Portal settings are untouched. */
  setCatalog(catalog: readonly CatalogEntry[]): void {
    this.catalog = catalog;
    for (const m of this.config.models) {
      if (this.has(m.id)) continue;
      this.remember(m);
      apply(m, this.original.get(m.id)!);
      this.fill(m);
    }
  }
  match(baseModel: string, protocol: Model['protocol']): CatalogValues | null { return matchCatalog(this.catalog, baseModel, protocol); }
  /** For models added while running (for example from the inventory). */
  adopt(model: Model): void { this.remember(model); if (!this.has(model.id)) this.fill(model); }
  private fill(model: Model) { const f = fillFromCatalog(model, this.catalog); if (f) this.fills.set(model.id, f); else this.fills.delete(model.id); }

  set(id: string, value: unknown): Promise<Model> { return this.serial.run(() => this.setNow(id, value)); }
  private async setNow(id: string, value: unknown): Promise<Model> {
    const model = this.config.models.find(m => m.id === id);
    if (!model) throw new GatewayError(404, 'unknown_model', 'Unknown Gateway model.');
    this.remember(model);
    const reset = !!value && typeof value === 'object' && 'reset' in value && value.reset === true;
    const parsed = reset ? null : entrySchema.safeParse(value);
    if (parsed && !parsed.success) throw new GatewayError(400, 'invalid_model_settings', 'Limits must be positive whole numbers or null; tools, vision and reasoning must be true, false or null.');
    const next = { ...this.entries };
    if (reset) delete next[id]; else next[id] = parsed!.data!;
    await this.save(next);
    apply(model, reset ? this.original.get(id)! : parsed!.data!);
    if (reset) this.fill(model); else this.fills.delete(id);
    return model;
  }

  private remember(m: Model) {
    if (!this.original.has(m.id)) this.original.set(m.id, { limits: { ...m.limits }, capabilities: { ...m.capabilities } });
  }
  private async save(next: Record<string, Entry>) {
    try { await writeFileAtomic(this.path, JSON.stringify({ models: next }, null, 2)); }
    catch { throw new GatewayError(503, 'model_settings_persistence_failed', 'Could not save model settings; nothing was changed.'); }
    this.entries = next;
  }
}
function apply(model: Model, entry: Entry) {
  model.limits = { ...entry.limits };
  model.capabilities = { ...entry.capabilities };
}
