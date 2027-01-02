import { z } from 'zod';
import { modelSchema, type Model } from './config.ts';
import type { Database } from './db/ledger.ts';
import { GatewayError } from './providers.ts';
import { issuersSchema, type TrustedIssuer } from './auth/issuers.ts';
import { SerialQueue } from './atomic-file.ts';
import { mobileAppsSchema, type MobileApp } from './mobile/settings.ts';

/**
 * A Foundry connection: which identity reaches which tenant and subscription. Only IDs are stored,
 * never secrets: "managed-identity" uses the Gateway's inference identity (same tenant),
 * "federated" uses workload identity federation through a multi-tenant app registration.
 */
export const onlineConnectionSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/).refine(id => id !== 'default', '"default" is reserved'),
  label: z.string().min(1).max(80),
  kind: z.enum(['managed-identity', 'federated']),
  tenantId: z.guid(),
  // Needed to list Foundry accounts (resource inventory); optional for inference only.
  subscriptionId: z.guid().optional(),
  // Federated only: the multi-tenant app registration that trusts the inference identity.
  clientId: z.guid().optional(),
}).strict().superRefine((c, ctx) => {
  if (c.kind === 'federated' && !c.clientId) ctx.addIssue({ code: 'custom', message: 'A federated connection needs the app registration client ID' });
  if (c.kind === 'managed-identity' && c.clientId) ctx.addIssue({ code: 'custom', message: 'A managed-identity connection has no client ID' });
});
export type OnlineConnection = z.infer<typeof onlineConnectionSchema>;

export const sectionSchemas = {
  connections: z.array(onlineConnectionSchema).max(50),
  models: z.array(modelSchema).max(200),
  apps: issuersSchema,
  mobileApps: mobileAppsSchema,
} as const;
export type Section = keyof typeof sectionSchemas;
export const SECTIONS = Object.keys(sectionSchemas) as Section[];
export interface SettingsSnapshot {
  connections: OnlineConnection[];
  models: Model[];
  apps: TrustedIssuer[];
  mobileApps: MobileApp[];
  versions: Record<Section, number>;
}

/**
 * Online runtime settings in PostgreSQL, shared by every replica. Writes use optimistic
 * concurrency (the caller's version must still be current) and record an audit row in the same
 * statement. Each replica polls the versions and applies changes, so an edit in the Portal reaches
 * all replicas within one poll interval.
 */
export class OnlineSettings {
  private readonly db: Database;
  private current: SettingsSnapshot;
  private readonly validate: (candidate: SettingsSnapshot) => void;
  private readonly listeners: ((snapshot: SettingsSnapshot) => void)[] = [];
  private readonly writes = new SerialQueue();
  private timer: NodeJS.Timeout | undefined;

  private constructor(db: Database, snapshot: SettingsSnapshot, validate: (candidate: SettingsSnapshot) => void) {
    this.db = db; this.current = snapshot; this.validate = validate;
  }

  /**
   * Loads the settings, first inserting `seed` for any section that does not exist yet (one-time
   * import of settings from an older deployment configuration). `validate` checks a whole
   * candidate snapshot (cross-references, endpoint rules) before any write.
   */
  static async load(db: Database, seed: Partial<Record<Section, unknown>>, validate: (candidate: SettingsSnapshot) => void = () => {}): Promise<OnlineSettings> {
    for (const section of SECTIONS) {
      const value = sectionSchemas[section].parse(seed[section] ?? []);
      await db.query('INSERT INTO gateway_settings (section, value, updated_by) VALUES ($1, $2, $3) ON CONFLICT (section) DO NOTHING', [section, JSON.stringify(value), 'bootstrap']);
    }
    return new OnlineSettings(db, await read(db), validate);
  }

  snapshot(): SettingsSnapshot { return structuredClone(this.current); }
  onChange(listener: (snapshot: SettingsSnapshot) => void): void { this.listeners.push(listener); }

  /** Replaces one section. 409 when `expectedVersion` is no longer current; 400 when invalid. */
  update<S extends Section>(section: S, value: unknown, expectedVersion: number, admin: string, summary: string): Promise<SettingsSnapshot> {
    return this.writes.run(async () => {
      const parsed = sectionSchemas[section].safeParse(value);
      if (!parsed.success) throw new GatewayError(400, 'invalid_settings', `Invalid ${section}: ${parsed.error.issues.map(i => `${i.path.join('.') || section}: ${i.message}`).slice(0, 3).join('; ')}`);
      const candidate = { ...this.snapshot(), [section]: parsed.data } as SettingsSnapshot;
      try { this.validate(candidate); }
      catch (e) { throw e instanceof GatewayError ? e : new GatewayError(400, 'invalid_settings', e instanceof Error ? e.message : 'Invalid settings'); }
      const rows = (await this.db.query(`WITH changed AS (
          UPDATE gateway_settings SET value = $2, version = version + 1, updated_at = now(), updated_by = $4
          WHERE section = $1 AND version = $3 RETURNING version)
        INSERT INTO admin_audit (admin, action, target, summary) SELECT $4, $5, $1, $6 FROM changed RETURNING (SELECT version FROM changed) AS version`,
        [section, JSON.stringify(parsed.data), expectedVersion, admin, `update_${section}`, summary.slice(0, 500)])).rows;
      if (!rows.length) throw new GatewayError(409, 'settings_conflict', 'The settings were changed by someone else or in another tab. Reload and try again.');
      this.apply(await read(this.db));
      return this.snapshot();
    });
  }

  /** Reloads when another replica changed a section. Errors keep the current settings. */
  async poll(): Promise<boolean> {
    const rows = (await this.db.query('SELECT section, version FROM gateway_settings')).rows;
    const changed = rows.some(r => Number(r.version) !== this.current.versions[String(r.section) as Section]);
    if (changed) this.apply(await read(this.db));
    return changed;
  }
  start(intervalMs = 15_000, onError: (error: unknown) => void = () => {}): void {
    this.timer = setInterval(() => { void this.poll().catch(onError); }, intervalMs);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); }

  async audit(limit = 200): Promise<{ at: string; admin: string; action: string; target: string; summary: string }[]> {
    return (await this.db.query('SELECT at, admin, action, target, summary FROM admin_audit ORDER BY at DESC, id DESC LIMIT $1', [Math.min(Math.max(limit, 1), 1000)])).rows
      .map(r => ({ at: r.at instanceof Date ? r.at.toISOString() : String(r.at), admin: String(r.admin), action: String(r.action), target: String(r.target), summary: String(r.summary) }));
  }
  /** Records an administrative action that is not a settings change (for example an inventory sync). */
  async record(admin: string, action: string, target: string, summary = ''): Promise<void> {
    await this.db.query('INSERT INTO admin_audit (admin, action, target, summary) VALUES ($1, $2, $3, $4)', [admin, action, target, summary.slice(0, 500)]);
  }

  private apply(snapshot: SettingsSnapshot): void {
    this.current = snapshot;
    for (const listener of this.listeners) listener(this.snapshot());
  }
}

async function read(db: Database): Promise<SettingsSnapshot> {
  const rows = (await db.query('SELECT section, value, version FROM gateway_settings')).rows;
  const get = (section: Section) => rows.find(r => r.section === section);
  const value = (section: Section) => {
    const v = get(section)?.value;
    return typeof v === 'string' ? JSON.parse(v) as unknown : v;
  };
  return {
    connections: sectionSchemas.connections.parse(value('connections') ?? []),
    models: sectionSchemas.models.parse(value('models') ?? []),
    apps: sectionSchemas.apps.parse(value('apps') ?? []),
    mobileApps: sectionSchemas.mobileApps.parse(value('mobileApps') ?? []),
    versions: Object.fromEntries(SECTIONS.map(s => [s, Number(get(s)?.version ?? 0)])) as Record<Section, number>,
  };
}
