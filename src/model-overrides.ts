import { readFile, rename, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Config, Model } from './config.ts';
import { GatewayError } from './providers.ts';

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
 */
export class ModelOverrides {
  private readonly config: Config;
  private readonly path: string;
  private entries: Record<string, Entry> = {};
  private readonly original = new Map<string, Entry>();
  constructor(config: Config, path: string) { this.config = config; this.path = path; }
  static async load(config: Config, path: string): Promise<ModelOverrides> {
    const o = new ModelOverrides(config, path);
    try { o.entries = fileSchema.parse(JSON.parse(await readFile(path, 'utf8'))).models; }
    catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; }
    for (const m of config.models) o.remember(m);
    for (const [id, entry] of Object.entries(o.entries)) { const m = config.models.find(x => x.id === id); if (m) apply(m, entry); }
    return o;
  }
  has(id: string): boolean { return id in this.entries; }

  async set(id: string, value: unknown): Promise<Model> {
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
    return model;
  }

  private remember(m: Model) {
    if (!this.original.has(m.id)) this.original.set(m.id, { limits: { ...m.limits }, capabilities: { ...m.capabilities } });
  }
  private async save(next: Record<string, Entry>) {
    const temp = `${this.path}.tmp`;
    try { await writeFile(temp, JSON.stringify({ models: next }, null, 2), { mode: 0o600 }); await rename(temp, this.path); }
    catch { throw new GatewayError(503, 'model_settings_persistence_failed', 'Could not save model settings; nothing was changed.'); }
    this.entries = next;
  }
}
function apply(model: Model, entry: Entry) {
  model.limits = { ...entry.limits };
  model.capabilities = { ...entry.capabilities };
}
