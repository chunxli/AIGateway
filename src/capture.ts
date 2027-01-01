import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { z } from 'zod';
import { GatewayError } from './providers.ts';
import { SerialQueue, writeFileAtomic } from './atomic-file.ts';
import type { Database } from './db/ledger.ts';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const GB = 1024 ** 3;
const settingsSchema = z.object({
  enabled: z.boolean(),
  // Bodies hold full conversations and images, so they get their own, shorter retention than the ledger.
  retentionDays: z.number().int().min(1).max(3650).nullable(),
  maxBytes: z.number().int().min(64 * 1024 ** 2).max(1024 * GB).nullable(),
}).strict();
export type CaptureSettings = z.infer<typeof settingsSchema>;
export const defaultCaptureSettings: CaptureSettings = { enabled: true, retentionDays: 7, maxBytes: 2 * GB };

/** Header names whose values are never captured. */
const SECRET_HEADERS = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'cookie', 'set-cookie', 'ocp-apim-subscription-key', 'x-aigw-internal']);
export const REDACTED = '[redacted]';

export interface CapturedHttp { headers: Record<string, string>; body: string; truncated: boolean; bytes: number }
export interface Capture {
  attemptId: string; caller: string; at: string; complete: boolean;
  request: CapturedHttp & { method: string; url: string };
  upstreamRequest: (CapturedHttp & { method: string; url: string }) | null;
  response: (CapturedHttp & { status: number; stream: boolean }) | null;
}

export function redactHeaders(headers: Iterable<[string, unknown]> | Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = Symbol.iterator in Object(headers) ? [...headers as Iterable<[string, unknown]>] : Object.entries(headers);
  for (const [name, value] of entries) {
    if (value === undefined) continue;
    const key = name.toLowerCase();
    out[key] = SECRET_HEADERS.has(key) ? REDACTED : Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

/** Accumulates a body up to a byte cap; the byte count keeps growing so truncation is visible. */
class BodyBuffer {
  private parts: string[] = [];
  private kept = 0;
  bytes = 0;
  truncated = false;
  private readonly decoder = new TextDecoder();
  private readonly cap: number;
  constructor(cap: number) { this.cap = cap; }
  push(chunk: Uint8Array | string): void {
    const size = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
    this.bytes += size;
    if (this.truncated) return;
    const room = this.cap - this.kept;
    if (size <= room) {
      this.parts.push(typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true }));
      this.kept += size;
      return;
    }
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    this.parts.push(this.decoder.decode(bytes.subarray(0, room)));
    this.kept = this.cap;
    this.truncated = true;
  }
  text(): string { return this.parts.join('') + (this.truncated ? '' : this.decoder.decode()); }
}

/** Mutable handle for one attempt; writes go to an entry already registered in the store. */
export class CaptureHandle {
  private readonly entry: Capture;
  private readonly store: CaptureStore;
  private responseBody: BodyBuffer | null = null;
  constructor(entry: Capture, store: CaptureStore) { this.entry = entry; this.store = store; }
  upstream(url: string, headers: Record<string, string>, body: string): void {
    const b = this.store.buffer(); b.push(body);
    const text = b.text();
    // Usually identical to the client body: share that string instead of keeping a second copy.
    const request = this.entry.request;
    const same = !b.truncated && !request.truncated && text.length === request.body.length && text === request.body;
    this.entry.upstreamRequest = { method: 'POST', url, headers: redactHeaders(headers), body: same ? request.body : text, truncated: b.truncated, bytes: b.bytes };
  }
  response(status: number, headers: Headers, stream: boolean): void {
    this.responseBody = this.store.buffer();
    this.entry.response = { status, headers: redactHeaders(headers), body: '', truncated: false, bytes: 0, stream };
  }
  body(chunk: Uint8Array | string): void { this.responseBody?.push(chunk); }
  finish(): void {
    if (this.entry.response && this.responseBody) {
      this.entry.response.body = this.responseBody.text();
      this.entry.response.truncated = this.responseBody.truncated;
      this.entry.response.bytes = this.responseBody.bytes;
    }
    this.entry.complete = true;
    this.store.persist(this.entry);
    this.store.trim();
  }
}

/**
 * Request and response capture for the Portal request details view. On by default and switchable
 * off; the setting persists. With a database, completed captures are stored gzip-compressed in
 * request_captures (subject to ledger retention and included in ledger backups); without one, a
 * bounded in-memory map is used. Credential headers are always redacted. Never written to logs.
 */
export class CaptureStore {
  private readonly serial = new SerialQueue();
  static readonly limits = { bodyBytes: 4 * 1024 * 1024, memoryEntries: 200, memoryBytes: 256 * 1024 * 1024 };
  settings: CaptureSettings = { ...defaultCaptureSettings };
  get enabled(): boolean { return this.settings.enabled; }
  failed = 0;
  lastCleanup: { at: string; deleted: number } | null = null;
  private readonly db: Database | undefined;
  private readonly settingsPath: string | undefined;
  private memory = new Map<string, Capture>();
  private writes = new Set<Promise<void>>();
  constructor(options: { db?: Database; settingsPath?: string } = {}) { this.db = options.db; this.settingsPath = options.settingsPath; }
  static async load(options: { db?: Database; settingsPath: string }): Promise<CaptureStore> {
    const store = new CaptureStore(options);
    try {
      const saved: unknown = JSON.parse(await readFile(options.settingsPath, 'utf8'));
      // Older files only stored { enabled }; missing fields take the defaults.
      store.settings = settingsSchema.parse({ ...defaultCaptureSettings, ...(saved && typeof saved === 'object' ? saved : {}) });
    } catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; }
    return store;
  }

  buffer(): BodyBuffer { return new BodyBuffer(CaptureStore.limits.bodyBytes); }
  async setEnabled(value: unknown): Promise<void> {
    if (typeof value !== 'boolean') throw new GatewayError(400, 'invalid_setting', 'enabled must be true or false.');
    await this.update({ enabled: value });
  }
  /** Updates any subset of the settings; the file is written before the change takes effect. */
  update(value: unknown): Promise<CaptureSettings> { return this.serial.run(() => this.updateNow(value)); }
  private async updateNow(value: unknown): Promise<CaptureSettings> {
    const parsed = settingsSchema.partial().strict().safeParse(value);
    const next = parsed.success ? settingsSchema.safeParse({ ...this.settings, ...parsed.data }) : parsed;
    if (!next.success) throw new GatewayError(400, 'invalid_setting', 'enabled must be true or false; retentionDays 1-3650 or null; maxBytes at least 64 MB or null.');
    if (this.settingsPath) {
      try { await writeFileAtomic(this.settingsPath, JSON.stringify(next.data)); }
      catch { throw new GatewayError(503, 'capture_persistence_failed', 'Could not save the capture setting; it was not changed.'); }
    }
    this.settings = next.data;
    return { ...this.settings };
  }
  /**
   * Deletes bodies older than the retention period, then the oldest ones beyond the size cap.
   * Deleted space is reused by later writes; the database files do not shrink on their own.
   */
  async cleanup(now = new Date()): Promise<number> {
    if (!this.db) return 0;
    await this.flush();
    let deleted = 0;
    if (this.settings.retentionDays !== null)
      deleted += (await this.db.query('DELETE FROM request_captures WHERE created_at < $1::timestamptz RETURNING attempt_id', [new Date(now.getTime() - this.settings.retentionDays * 86_400_000).toISOString()])).rows.length;
    if (this.settings.maxBytes !== null)
      deleted += (await this.db.query(`DELETE FROM request_captures WHERE attempt_id IN (
        SELECT attempt_id FROM (SELECT attempt_id, sum(size_bytes) OVER (ORDER BY created_at DESC, attempt_id) AS kept FROM request_captures) t WHERE kept > $1)
        RETURNING attempt_id`, [this.settings.maxBytes])).rows.length;
    if (deleted) await this.db.exec('VACUUM request_captures').catch(() => {});
    this.lastCleanup = { at: now.toISOString(), deleted };
    return deleted;
  }
  async clear(): Promise<void> {
    await this.flush();
    this.memory.clear();
    if (this.db) await this.db.query('DELETE FROM request_captures');
  }
  async state() {
    let count = this.memory.size, bytes = 0, oldest: string | null = null;
    if (this.db) {
      const row = (await this.db.query('SELECT count(*)::int AS n, COALESCE(sum(size_bytes), 0)::bigint AS b, min(created_at) AS t FROM request_captures')).rows[0] ?? {};
      count = Number(row.n ?? 0); bytes = Number(row.b ?? 0);
      oldest = row.t instanceof Date ? row.t.toISOString() : typeof row.t === 'string' ? row.t : null;
    }
    return { ...this.settings, storage: this.db ? 'database' as const : 'memory' as const, count, bytes, oldest, failed: this.failed, lastCleanup: this.lastCleanup, limits: CaptureStore.limits };
  }
  async get(attemptId: string, caller: string): Promise<Capture | null> {
    const mem = this.memory.get(attemptId);
    if (mem) return mem.caller === caller ? mem : null;
    if (!this.db || !/^[0-9a-f-]{36}$/i.test(attemptId)) return null;
    const row = (await this.db.query('SELECT data FROM request_captures WHERE attempt_id = $1 AND caller = $2', [attemptId, caller])).rows[0];
    if (!row) return null;
    const data = row.data instanceof Uint8Array ? row.data : Buffer.from(String(row.data));
    return JSON.parse((await gunzipAsync(data)).toString('utf8')) as Capture;
  }

  start(attemptId: string, caller: string, request: { method: string; url: string; headers: Record<string, unknown>; body: unknown }): CaptureHandle | null {
    if (!this.enabled) return null;
    const b = this.buffer();
    b.push(request.body === undefined ? '' : JSON.stringify(request.body));
    const entry: Capture = {
      attemptId, caller, at: new Date().toISOString(), complete: false,
      request: { method: request.method, url: request.url, headers: redactHeaders(request.headers), body: b.text(), truncated: b.truncated, bytes: b.bytes },
      upstreamRequest: null, response: null,
    };
    // In-flight captures are readable from memory; with a database they move there when complete.
    this.memory.set(attemptId, entry);
    this.trim();
    return new CaptureHandle(entry, this);
  }
  /** Persists a completed capture. Failures never affect the inference response. */
  persist(entry: Capture): void {
    if (!this.db) return;
    const db = this.db;
    const write = (async () => {
      try {
        const data = await gzipAsync(Buffer.from(JSON.stringify(entry)));
        await db.query('INSERT INTO request_captures(attempt_id, caller, created_at, complete, size_bytes, data) VALUES ($1,$2,$3::timestamptz,$4,$5,$6) ON CONFLICT (attempt_id) DO UPDATE SET complete = EXCLUDED.complete, size_bytes = EXCLUDED.size_bytes, data = EXCLUDED.data',
          [entry.attemptId, entry.caller, entry.at, entry.complete, data.length, data]);
        this.memory.delete(entry.attemptId);
      } catch { this.failed++; }
    })().finally(() => { this.writes.delete(write); });
    this.writes.add(write);
  }
  async flush(): Promise<void> { await Promise.all(this.writes); }
  /**
   * Keeps memory bounded by entry count and by total body size (three bodies of up to 4 MB each per
   * entry would otherwise reach gigabytes). Oldest completed entries go first; in-flight ones stay.
   */
  trim(): void {
    // A shared request/upstream body string is held once, so it counts once.
    const size = (e: Capture) => e.request.body.length + (e.upstreamRequest && e.upstreamRequest.body !== e.request.body ? e.upstreamRequest.body.length : 0) + (e.response?.body.length ?? 0);
    let total = 0;
    for (const e of this.memory.values()) total += size(e);
    for (const [id, e] of this.memory) {
      if (this.memory.size <= CaptureStore.limits.memoryEntries && total <= CaptureStore.limits.memoryBytes) break;
      if (!e.complete) continue;
      total -= size(e);
      this.memory.delete(id);
    }
  }
}
