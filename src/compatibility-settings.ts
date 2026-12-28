import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { GatewayError } from './providers.ts';

const schema = z.object({
  thinkingBindingRecovery: z.boolean(),
  models: z.record(z.string().min(1).max(200), z.boolean()).default({}),
}).strict();
export type CompatibilitySettingsValue = z.infer<typeof schema>;

export class CompatibilitySettings {
  private value: CompatibilitySettingsValue = { thinkingBindingRecovery: true, models: {} };
  private queue: Promise<void> = Promise.resolve();
  private readonly path: string | undefined;
  constructor(path?: string) { this.path = path; }

  /** A per-model override wins; otherwise the global default applies. */
  enabledFor(modelId: string): boolean { return this.value.models[modelId] ?? this.value.thinkingBindingRecovery; }

  static async load(path: string): Promise<CompatibilitySettings> {
    const settings = new CompatibilitySettings(path);
    try { settings.value = schema.parse(JSON.parse(await readFile(path, 'utf8'))); }
    catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; }
    return settings;
  }

  snapshot(): CompatibilitySettingsValue { return { ...this.value, models: { ...this.value.models } }; }

  async update(value: unknown, knownModels?: readonly string[]): Promise<CompatibilitySettingsValue> {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new GatewayError(400, 'invalid_compatibility_settings', 'Provide a boolean thinkingBindingRecovery setting and optional boolean per-model overrides.');
    if (knownModels && Object.keys(parsed.data.models).some(id => !knownModels.includes(id)))
      throw new GatewayError(400, 'invalid_compatibility_settings', 'Per-model overrides must reference configured platform model IDs.');
    const task = this.queue.then(async () => {
      if (this.path) {
        const temp = `${this.path}.${randomUUID()}.tmp`;
        try {
          await mkdir(dirname(this.path), { recursive: true });
          await writeFile(temp, JSON.stringify(parsed.data), { mode: 0o600, flag: 'wx' });
          await rename(temp, this.path);
        } catch {
          await unlink(temp).catch(() => {});
          throw new GatewayError(503, 'compatibility_persistence_failed', 'Could not save compatibility settings; the active setting was not changed.');
        }
      }
      this.value = parsed.data;
      return this.snapshot();
    });
    this.queue = task.then(() => {}, () => {});
    return task;
  }
}
