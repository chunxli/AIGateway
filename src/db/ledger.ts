import { mkdir, readFile, unlink } from 'node:fs/promises';
import { acquirePidLock } from '../pid-lock.ts';
import { dirname } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import type { BillingContext, StreamStats, Usage } from '../observation.ts';
import type { Model } from '../config.ts';

export interface Attempt {
  requestId: string; attemptId: string; caller: string; model: Model;
  status: string; httpStatus: number | null; errorCode: string | null; upstreamRequestId: string | null;
  ttfbMs: number | null; firstContentMs: number | null; durationMs: number;
  completeness: string; usage: Usage; purpose: 'inference' | 'acceptance' | 'benchmark'; createdAt?: string;
  thinking?: ThinkingRecord | null;
  lastContentMs?: number | null;
  streamStats?: StreamStats | null;
  upstreamMeta?: UpstreamMeta | null;
}
/** Upstream-reported identity and billing attributes; header values are validated labels only. */
export interface UpstreamMeta { servedModel: string | null; region: string | null; processedTier: string | null; billing: BillingContext; rateLimit?: RateLimit | null }
/** Remaining upstream quota reported in x-ratelimit-* headers at the time of the response. */
export interface RateLimit { limitRequests: number | null; remainingRequests: number | null; limitTokens: number | null; remainingTokens: number | null; resetRequests: string | null; resetTokens: string | null }
/** Metadata only: no thinking text, signatures or message paths. */
export interface ThinkingRecord {
  clientMode: string | null;
  policy: 'gateway_drop_block' | 'client' | 'none';
  recoveryEnabled: boolean;
  droppedThinking: number | null;
  transformations: Record<string, number> | null;
}
const migrations = ['001-initial.sql', '002-thinking.sql', '003-performance-billing.sql', '004-inventory-benchmark.sql', '005-request-captures.sql', '006-online.sql', '007-online-settings.sql', '008-video-jobs.sql', '009-app-attest.sql'];
export interface ListOptions {
  limit?: number; offset?: number; since?: Date; model?: string; status?: 'ok' | 'error'; purpose?: Attempt['purpose'];
  /** Online administrators: records of every caller, optionally one app's ("<appId>:" callers). */
  allCallers?: boolean; app?: string;
}
export const MAX_LIST = 10000;
export interface Ledger {
  record(attempt: Attempt): Promise<void>;
  list(caller: string, options?: ListOptions): Promise<Record<string, unknown>[]>;
  /** Total rows matching the same filters as list, ignoring limit/offset. Optional for simple ledgers. */
  count?(caller: string, options?: ListOptions): Promise<number>;
  bind(id: string, caller: string, model: string, route: string): Promise<void>;
  affinity(id: string, caller: string): Promise<Record<string, unknown> | undefined>;
  close(): Promise<void>;
}
export interface Database {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  exec(sql: string): Promise<unknown>;
  /** Runs a multi-statement script in one transaction, without the short per-query timeout. */
  transaction(sql: string): Promise<void>;
  /** Embedded PGlite only: a gzip tarball of the data directory for backups. */
  dump?(): Promise<Blob>;
  close(): Promise<void>;
}
/**
 * url: external PostgreSQL. dataDir: embedded PGlite persisted to a local folder (same SQL and
 * migrations as PostgreSQL). Neither: in-memory PGlite for tests.
 */
export async function openDatabase(url?: string, dataDir?: string, options: { password?: () => Promise<string> } = {}): Promise<Database> {
  if (url) {
    // A password function supplies a fresh Entra access token per connection (managed identity);
    // the URL then carries no password at all.
    const target = postgresTarget(url, options.password);
    // A query timeout keeps request-path writes from hanging; list and export reads get more room.
    // 10 s to connect: a first TLS connection with Entra token validation can take several seconds.
    const pool = new pg.Pool({ ...target, connectionTimeoutMillis: 10_000, query_timeout: 15000 });
    const transaction = async (sql: string) => {
      // A dedicated client without query_timeout: index builds on a large table can take a while.
      const client = new pg.Client({ ...target, connectionTimeoutMillis: 10_000 });
      await client.connect();
      try {
        await client.query('BEGIN');
        try { await client.query(sql); await client.query('COMMIT'); }
        catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
      } finally { await client.end(); }
    };
    return { query: (s, p) => pool.query(s, p), exec: s => pool.query(s), transaction, close: () => pool.end() };
  }
  if (!dataDir) {
    const db = new PGlite();
    return { query: (s, p) => db.query<Record<string, unknown>>(s, p), exec: s => db.exec(s), transaction: s => pgliteTransaction(db, s), close: () => db.close(), dump: () => db.dumpDataDir('gzip') };
  }
  const release = await lockDataDir(dataDir);
  let db: PGlite;
  try { db = new PGlite(dataDir); await db.waitReady; }
  catch (e) { await release(); throw e; }
  return {
    query: (s, p) => db.query<Record<string, unknown>>(s, p), exec: s => db.exec(s), transaction: s => pgliteTransaction(db, s), dump: () => db.dumpDataDir('gzip'),
    close: async () => { try { await db.close(); } finally { await release(); } },
  };
}
/**
 * pg options for a server URL. With a password function (Entra tokens) the fields are passed one by
 * one: pg merges a parsed connection string over explicit options, and the URL's empty password
 * would silently replace the function. TLS verifies the server certificate unless sslmode=disable.
 */
export function postgresTarget(url: string, password?: () => Promise<string>): pg.PoolConfig {
  if (!password) return { connectionString: url };
  const u = new URL(url);
  return {
    host: u.hostname, port: Number(u.port) || 5432,
    database: decodeURIComponent(u.pathname.replace(/^\//, '')) || 'postgres',
    user: decodeURIComponent(u.username), password,
    ssl: u.searchParams.get('sslmode') === 'disable' ? false : { rejectUnauthorized: true, servername: u.hostname },
  };
}
async function pgliteTransaction(db: PGlite, sql: string): Promise<void> { await db.transaction(async tx => { await tx.exec(sql); }); }
// PGlite's files must have a single writer. A lock left by a killed process is reclaimed only
// when its recorded holder is no longer running (see acquirePidLock).
const openDataDirs = new Set<string>();
async function lockDataDir(dataDir: string): Promise<() => Promise<void>> {
  const path = `${dataDir}.lock`;
  if (openDataDirs.has(path)) throw new Error('Ledger data directory is in use by this process');
  await mkdir(dirname(path), { recursive: true });
  await acquirePidLock(path, { reclaimWithoutPid: true, ownPidIsStale: true, busy: pid => pid ? `Ledger data directory is in use by process ${pid}` : 'Could not lock the ledger data directory' });
  openDataDirs.add(path);
  return async () => { openDataDirs.delete(path); await unlink(path).catch(() => {}); };
}
/**
 * Applies each migration that is not yet recorded in schema_migrations, one transaction per file, so
 * a migration runs exactly once and a failed one leaves nothing half-applied.
 */
export async function migrate(db: Database): Promise<void> {
  await db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const applied = new Set((await db.query('SELECT version FROM schema_migrations')).rows.map(r => Number(r.version)));
  for (const file of migrations) {
    const version = Number.parseInt(file, 10);
    if (applied.has(version)) continue;
    const sql = await readFile(new URL(`./${file}`, import.meta.url), 'utf8');
    await db.transaction(`${sql}\nINSERT INTO schema_migrations(version) VALUES (${version}) ON CONFLICT DO NOTHING;`);
  }
}
export class SqlLedger implements Ledger {
  private db: Database;
  constructor(db: Database) { this.db = db; }
  async record(a: Attempt): Promise<void> {
    await this.db.query('INSERT INTO requests(request_id,caller) VALUES ($1,$2) ON CONFLICT DO NOTHING', [a.requestId, a.caller]);
    await this.db.query(`INSERT INTO attempts(attempt_id,request_id,model_id,resource,deployment,model_version,protocol,status,http_status,error_code,upstream_request_id,
          ttfb_ms,first_content_ms,duration_ms,completeness,usage,purpose,created_at,thinking,last_content_ms,stream_stats,upstream_meta)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,COALESCE($18::timestamptz,now()),$19,$20,$21,$22) ON CONFLICT (attempt_id) DO NOTHING`,
        [a.attemptId, a.requestId, a.model.id, a.model.resource, a.model.deployment, a.model.version, a.model.protocol, a.status, a.httpStatus, a.errorCode, a.upstreamRequestId, a.ttfbMs, a.firstContentMs, a.durationMs, a.completeness, JSON.stringify(a.usage), a.purpose, a.createdAt ?? null,
          a.thinking ? JSON.stringify(a.thinking) : null, a.lastContentMs ?? null, a.streamStats ? JSON.stringify(a.streamStats) : null, a.upstreamMeta ? JSON.stringify(a.upstreamMeta) : null]);
  }
  async list(caller: string, options: ListOptions = {}): Promise<Record<string, unknown>[]> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), MAX_LIST);
    const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
    const [where, params] = filters(caller, options);
    return (await this.db.query(`SELECT a.*, r.caller FROM attempts a JOIN requests r USING(request_id) WHERE ${where}
      ORDER BY a.created_at DESC, a.attempt_id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset])).rows;
  }
  async count(caller: string, options: ListOptions = {}): Promise<number> {
    const [where, params] = filters(caller, options);
    return Number((await this.db.query(`SELECT count(*)::int AS n FROM attempts a JOIN requests r USING(request_id) WHERE ${where}`, params)).rows[0]?.n ?? 0);
  }
  /** Deletes attempts created before the cutoff, then requests left without attempts and expired affinity. */
  async purge(before: Date): Promise<number> {
    // Counted in the database instead of returning every deleted ID.
    const deleted = Number((await this.db.query('WITH d AS (DELETE FROM attempts WHERE created_at < $1::timestamptz RETURNING 1) SELECT count(*) AS n FROM d', [before.toISOString()])).rows[0]?.n ?? 0);
    await this.db.query('DELETE FROM requests r WHERE NOT EXISTS (SELECT 1 FROM attempts a WHERE a.request_id = r.request_id)');
    await this.db.query('DELETE FROM response_affinity WHERE expires_at < now()');
    await this.db.query('DELETE FROM request_captures WHERE created_at < $1::timestamptz', [before.toISOString()]);
    return deleted;
  }
  async oldest(caller: string): Promise<string | null> {
    const v = (await this.db.query('SELECT min(a.created_at) AS t FROM attempts a JOIN requests r USING(request_id) WHERE r.caller=$1', [caller])).rows[0]?.t;
    return v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : null;
  }
  async bind(id: string, caller: string, model: string, route: string): Promise<void> {
    await this.db.query(`INSERT INTO response_affinity(response_id,caller,model_id,route_key,expires_at) VALUES($1,$2,$3,$4,now()+interval '23 hours') ON CONFLICT DO NOTHING`, [id, caller, model, route]);
  }
  async affinity(id: string, caller: string): Promise<Record<string, unknown> | undefined> {
    return (await this.db.query('SELECT model_id,route_key FROM response_affinity WHERE response_id=$1 AND caller=$2 AND expires_at>now()', [id, caller])).rows[0];
  }
  close(): Promise<void> { return this.db.close(); }
}
// Parameterised filters shared by list and count; values never interpolate into SQL text.
function filters(caller: string, o: ListOptions): [string, unknown[]] {
  const params: unknown[] = [];
  const where: string[] = [];
  if (!o.allCallers) { params.push(caller); where.push(`r.caller = $${params.length}`); }
  // App IDs are [a-z0-9-], so the LIKE pattern needs no escaping; the caller index serves the prefix.
  if (o.app !== undefined) {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(o.app)) throw new Error('Invalid app filter');
    params.push(`${o.app}:%`); where.push(`r.caller LIKE $${params.length}`);
  }
  if (!where.length) where.push('TRUE');
  if (o.since) { params.push(o.since.toISOString()); where.push(`a.created_at >= $${params.length}::timestamptz`); }
  if (o.model) { params.push(o.model); where.push(`a.model_id = $${params.length}`); }
  if (o.status === 'ok') where.push("a.status = 'success'");
  if (o.status === 'error') where.push("a.status <> 'success'");
  if (o.purpose) { params.push(o.purpose); where.push(`a.purpose = $${params.length}`); }
  return [where.join(' AND '), params];
}
export function routeKey(model: Model): string { return JSON.stringify([model.endpoint, model.deployment]); }
