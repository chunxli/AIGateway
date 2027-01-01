import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { GatewayError } from '../providers.ts';
import { SerialQueue, writeFileAtomic } from '../atomic-file.ts';
import type { Database, SqlLedger } from './ledger.ts';

const settingsSchema = z.object({ retentionDays: z.number().int().min(1).max(3650).nullable() }).strict();
export type LedgerSettings = z.infer<typeof settingsSchema>;
const KEEP_BACKUPS = 10;

/** Retention, backups and CSV export for the local ledger. Never touches inference paths. */
export class LedgerMaintenance {
  private readonly serial = new SerialQueue();
  private settings: LedgerSettings = { retentionDays: null };
  readonly db: Database;
  readonly ledger: SqlLedger;
  private readonly settingsPath: string;
  private readonly backupDir: string;
  private readonly label: string;
  lastPurge: { at: string; deleted: number } | null = null;
  constructor(options: { db: Database; ledger: SqlLedger; settingsPath: string; backupDir: string; label: string }) {
    this.db = options.db; this.ledger = options.ledger; this.settingsPath = options.settingsPath; this.backupDir = options.backupDir; this.label = options.label;
  }
  static async load(options: ConstructorParameters<typeof LedgerMaintenance>[0]): Promise<LedgerMaintenance> {
    const m = new LedgerMaintenance(options);
    try { m.settings = settingsSchema.parse(JSON.parse(await readFile(options.settingsPath, 'utf8'))); }
    catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; }
    return m;
  }
  get retentionDays(): number | null { return this.settings.retentionDays; }

  setRetention(value: unknown): Promise<LedgerSettings> { return this.serial.run(() => this.setRetentionNow(value)); }
  private async setRetentionNow(value: unknown): Promise<LedgerSettings> {
    const parsed = settingsSchema.safeParse(value);
    if (!parsed.success) throw new GatewayError(400, 'invalid_retention', 'retentionDays must be a whole number of days (1-3650) or null to keep everything.');
    try { await writeFileAtomic(this.settingsPath, JSON.stringify(parsed.data)); }
    catch { throw new GatewayError(503, 'retention_persistence_failed', 'Could not save the retention setting; it was not changed.'); }
    this.settings = parsed.data;
    return { ...this.settings };
  }

  /** Applies the retention period; does nothing when retention is unlimited. */
  async applyRetention(now = new Date()): Promise<number> {
    if (this.settings.retentionDays === null) return 0;
    const deleted = await this.ledger.purge(new Date(now.getTime() - this.settings.retentionDays * 86_400_000));
    this.lastPurge = { at: now.toISOString(), deleted };
    return deleted;
  }

  async backup(now = new Date()): Promise<{ name: string; size: number }> {
    if (!this.db.dump) throw new GatewayError(409, 'backup_unsupported', 'Backups are available for the embedded PGlite ledger only; use pg_dump for PostgreSQL.');
    const blob = await this.db.dump();
    await mkdir(this.backupDir, { recursive: true });
    const name = `ledger-${this.label}-${now.toISOString().replace(/[:.]/g, '-')}.tar.gz`;
    const bytes = Buffer.from(await blob.arrayBuffer());
    await writeFile(join(this.backupDir, name), bytes, { mode: 0o600 });
    const old = (await this.backups()).slice(KEEP_BACKUPS);
    for (const b of old) await unlink(join(this.backupDir, b.name)).catch(() => {});
    return { name, size: bytes.length };
  }

  async backups(): Promise<{ name: string; size: number; createdAt: string }[]> {
    let names: string[];
    try { names = (await readdir(this.backupDir)).filter(n => /^ledger-[\w-]+\.tar\.gz$/.test(n)); }
    catch (e) { if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return []; throw e; }
    const items = await Promise.all(names.map(async name => { const s = await stat(join(this.backupDir, name)); return { name, size: s.size, createdAt: s.mtime.toISOString() }; }));
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}

const csvColumns = ['created_at', 'request_id', 'attempt_id', 'model_id', 'deployment', 'model_version', 'protocol', 'purpose', 'status', 'http_status', 'error_code',
  'ttfb_ms', 'first_content_ms', 'last_content_ms', 'duration_ms', 'input_tokens', 'cached_input_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens',
  'completeness', 'estimate_status', 'estimated_cost', 'currency', 'thinking_policy', 'dropped_thinking', 'served_model', 'region'] as const;
function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = value instanceof Date ? value.toISOString() : String(value);
  // Quote everything that could break a row, and neutralise spreadsheet formula prefixes.
  const safe = /^[=+\-@]/.test(text) && !/^-?\d/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
const obj = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
/** Metadata-only CSV of request attempts (with estimates already attached by the caller). */
export function toCsv(rows: Record<string, unknown>[]): string {
  const lines = [csvColumns.join(',')];
  for (const r of rows) {
    const usage = obj(r.usage), estimate = obj(r.estimate), thinking = obj(r.thinking), meta = obj(r.upstream_meta);
    const values: Record<(typeof csvColumns)[number], unknown> = {
      created_at: r.created_at, request_id: r.request_id, attempt_id: r.attempt_id, model_id: r.model_id, deployment: r.deployment, model_version: r.model_version,
      protocol: r.protocol, purpose: r.purpose, status: r.status, http_status: r.http_status, error_code: r.error_code,
      ttfb_ms: r.ttfb_ms, first_content_ms: r.first_content_ms, last_content_ms: r.last_content_ms, duration_ms: r.duration_ms,
      input_tokens: usage.input, cached_input_tokens: usage.cachedInput, cache_write_tokens: usage.cacheCreation, output_tokens: usage.output, reasoning_tokens: usage.reasoning,
      completeness: r.completeness, estimate_status: estimate.status, estimated_cost: estimate.amount, currency: estimate.currency,
      thinking_policy: thinking.policy, dropped_thinking: thinking.droppedThinking, served_model: meta.servedModel, region: meta.region,
    };
    lines.push(csvColumns.map(c => cell(values[c])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
