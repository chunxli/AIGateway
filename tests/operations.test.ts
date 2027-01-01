import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createGateway, devAuthenticator } from '../src/gateway.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { startMock, type MockOptions } from '../src/testkit/mock.ts';
import { migrate, openDatabase, SqlLedger, type Attempt, type Ledger } from '../src/db/ledger.ts';
import { LedgerSpool } from '../src/db/spool.ts';
import { LedgerMaintenance, toCsv } from '../src/db/maintenance.ts';
import type { Price } from '../src/pricing.ts';
import { CaptureStore } from '../src/capture.ts';

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });
const H = { authorization: 'Bearer t' };
const price: Price = { baseModels: ['mock-claude', 'mock-gpt'], currency: 'USD', unit: 'per_1m_tokens', input: 1, output: 2, cacheRead: null, cacheWrite5m: null, cacheWrite1h: null, cacheWrite30m: null, cacheWrite12h: null, source: 'manual', effectiveFrom: null };

async function setup(mockOptions: MockOptions = {}, extra: { prices?: Price[]; failingLedger?: boolean; modify?: (c: Config) => void } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-ops-'));
  closers.push(() => rm(directory, { recursive: true, force: true }));
  const mock = await startMock(mockOptions);
  closers.push(() => mock.close());
  const config = await loadConfig();
  config.models.forEach(m => { m.endpoint = `${mock.baseUrl}/v1/${m.protocol}`; });
  extra.modify?.(config);
  const db = await openDatabase();
  closers.push(() => db.close());
  await migrate(db);
  const sql = new SqlLedger(db);
  const ledger: Ledger = extra.failingLedger ? { ...sql, list: sql.list.bind(sql), bind: sql.bind.bind(sql), affinity: sql.affinity.bind(sql), close: sql.close.bind(sql), record: async () => { throw new Error('DB down'); } } : sql;
  const spool = new LedgerSpool(join(directory, 'spool.jsonl'));
  const maintenance = await LedgerMaintenance.load({ db, ledger: sql, settingsPath: join(directory, 'ledger-settings.json'), backupDir: join(directory, 'backups'), label: 'test' });
  const capture = await CaptureStore.load({ db, settingsPath: join(directory, 'capture.json') });
  const app = createGateway({ config, ledger, spool, maintenance, capture, prices: extra.prices ?? [price], authenticator: devAuthenticator('t') });
  closers.push(() => app.close());
  const portal = (method: 'GET' | 'POST', url: string, payload?: unknown) => app.inject({ method, url, headers: { ...H, host: `127.0.0.1:${config.port}`, ...(method === 'POST' ? { origin: `http://127.0.0.1:${config.port}` } : {}) }, payload: payload as object | undefined });
  const call = (protocol: string, body: object) => app.inject({ method: 'POST', url: `/v1/${protocol}`, headers: H, payload: body });
  return { app, config, db, sql, spool, maintenance, capture, directory, portal, call };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
const attempt = async (over: Partial<Attempt> = {}): Promise<Attempt> => ({ requestId: randomUUID(), attemptId: randomUUID(), caller: 'dev-local', model: (await loadConfig()).models[0]!, status: 'success', httpStatus: 200, errorCode: null, upstreamRequestId: null, ttfbMs: 1, firstContentMs: 2, durationMs: 3, completeness: 'complete', usage: { input: 1, output: 1, cachedInput: null, cacheCreation: null, reasoning: null }, purpose: 'inference', ...over });

describe('rate limits and server-side paging', () => {
  it('records upstream x-ratelimit headroom with each attempt', async () => {
    const { call, portal } = await setup();
    await call('responses', { model: 'mock-gpt', input: 'x' });
    await settle();
    const row = (await portal('GET', '/portal/api/requests')).json().data[0];
    expect(row.upstream_meta.rateLimit).toEqual({ limitRequests: 1000, remainingRequests: 998, limitTokens: 1000000, remainingTokens: 987654, resetRequests: null, resetTokens: '6ms' });
  });
  it('pages and filters in the database and reports the total', async () => {
    const { sql, portal } = await setup();
    const model = (await loadConfig()).models;
    for (let i = 0; i < 7; i++) await sql.record(await attempt({ model: model[i % 2]!, status: i % 3 === 0 ? 'failed' : 'success', createdAt: new Date(Date.UTC(2026, 11, 1, i)).toISOString() }));
    const page = (await portal('GET', '/portal/api/requests?limit=2&offset=2')).json();
    expect(page.total).toBe(7);
    expect(page.data.map((r: { created_at: string }) => new Date(r.created_at).getUTCHours())).toEqual([4, 3]);
    expect((await portal('GET', '/portal/api/requests?status=error')).json().total).toBe(3);
    expect((await portal('GET', '/portal/api/requests?model=mock-gpt&status=ok')).json().total).toBe(2);
  });
});

describe('ledger write spool', () => {
  it('keeps attempts that fail to write and replays them idempotently', async () => {
    const { call, spool, sql } = await setup({}, { failingLedger: true });
    await call('responses', { model: 'mock-gpt', input: 'x' });
    await settle();
    expect(spool.pending).toBe(1);
    expect(await sql.list('dev-local')).toHaveLength(0);
    // The replay keeps the original time instead of stamping the replay time.
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(await spool.flush(sql)).toEqual({ written: 1, remaining: 0 });
    expect(await spool.flush(sql)).toEqual({ written: 0, remaining: 0 });
    const [row] = await sql.list('dev-local');
    expect(Date.now() - new Date(row!.created_at as string | Date).getTime()).toBeGreaterThan(1000);
  });
});

describe('retention, backup and CSV export', () => {
  it('purges only records older than the retention period, after confirmation', async () => {
    const { sql, portal, maintenance } = await setup();
    await sql.record(await attempt({ createdAt: new Date(Date.now() - 40 * 86_400_000).toISOString() }));
    await sql.record(await attempt());
    expect((await portal('POST', '/portal/api/ledger/retention', { retentionDays: 0 })).statusCode).toBe(400);
    expect((await portal('POST', '/portal/api/ledger/retention', { retentionDays: 30 })).statusCode).toBe(200);
    expect((await portal('POST', '/portal/api/ledger/purge', {})).statusCode).toBe(400);
    expect((await portal('POST', '/portal/api/ledger/purge', { confirm: true })).json()).toEqual({ deleted: 1 });
    expect(await sql.count('dev-local')).toBe(1);
    expect(maintenance.retentionDays).toBe(30);
    expect((await portal('POST', '/portal/api/ledger/retention', { retentionDays: null })).json().settings.retentionDays).toBeNull();
    expect(await maintenance.applyRetention()).toBe(0);
  });
  it('writes a restorable backup and lists it', async () => {
    const { portal, directory, sql } = await setup();
    await sql.record(await attempt());
    const r = (await portal('POST', '/portal/api/ledger/backup')).json();
    expect(r.backup.size).toBeGreaterThan(0);
    expect(await readdir(join(directory, 'backups'))).toEqual([r.backup.name]);
    const info = (await portal('GET', '/portal/api/ledger')).json();
    expect(info).toMatchObject({ total: 1, retentionDays: null, backups: [{ name: r.backup.name }] });
    const { PGlite } = await import('@electric-sql/pglite');
    const restored = new PGlite({ loadDataDir: new Blob([await readFile(join(directory, 'backups', r.backup.name))]) });
    expect((await restored.query<{ n: number }>('SELECT count(*)::int AS n FROM attempts')).rows[0]?.n).toBe(1);
    await restored.close();
  });
  it('exports metadata CSV with escaping and formula neutralisation', async () => {
    const csv = toCsv([{ created_at: new Date('2026-12-25T00:00:00Z'), model_id: '=HYPERLINK("x")', error_code: 'a,b', usage: { input: 3, output: 4 }, estimate: { status: 'estimated', amount: 0.5, currency: 'USD' }, ttfb_ms: -1 }]);
    const [header, line] = csv.trim().split('\r\n');
    expect(header).toContain('estimated_cost');
    expect(line).toContain(`"'=HYPERLINK(""x"")"`);
    expect(line).toContain('"a,b"');
    expect(line).toContain(',-1,');
    const { call, portal } = await setup();
    await call('responses', { model: 'mock-gpt', input: 'x' });
    await settle();
    const r = await portal('GET', '/portal/api/requests.csv');
    expect(r.headers['content-type']).toContain('text/csv');
    expect(r.body.split('\r\n').filter(Boolean)).toHaveLength(2);
  });
});

describe('manual budgeted benchmark', () => {
  const params = { modelId: 'mock-gpt', requests: 4, concurrency: 2, maxOutputTokens: 64, prompt: 'short', budgetUsd: 1 };
  const waitFor = async (portal: Awaited<ReturnType<typeof setup>>['portal'], id: string) => {
    for (let i = 0; i < 100; i++) {
      const run = (await portal('GET', '/portal/api/benchmarks')).json().runs.find((r: { id: string }) => r.id === id);
      if (run.status !== 'running' && run.summary.ttftP50 !== null || run.status === 'stopped') return run;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('benchmark did not finish');
  };
  it('requires confirmation, a price and a sufficient budget before any request', async () => {
    let upstream = 0;
    const { portal } = await setup({ onRequest: () => { upstream++; } });
    expect((await portal('POST', '/portal/api/benchmarks', params)).json().error.type).toBe('confirmation_required');
    expect((await portal('POST', '/portal/api/benchmarks', { ...params, confirm: true, budgetUsd: 0.0000001 })).json().error.type).toBe('benchmark_over_budget');
    expect((await portal('POST', '/portal/api/benchmarks', { ...params, requests: 500, confirm: true })).statusCode).toBe(400);
    const { portal: noPrice } = await setup({}, { prices: [] });
    expect((await noPrice('POST', '/portal/api/benchmarks', { ...params, confirm: true })).json().error.type).toBe('benchmark_no_price');
    expect(upstream).toBe(0);
  });
  it('runs the requested count through the Gateway and records purpose=benchmark', async () => {
    const { portal, sql } = await setup({ delayMs: 2 });
    const estimate = (await portal('POST', '/portal/api/benchmarks/estimate', params)).json();
    expect(estimate.worstCaseUsd).toBeCloseTo(4 * (30 * 1 + 64 * 2) / 1e6, 10);
    const started = (await portal('POST', '/portal/api/benchmarks', { ...params, confirm: true })).json().run;
    const run = await waitFor(portal, started.id);
    expect(run).toMatchObject({ status: 'completed', summary: { attempts: 4, success: 4, stopReason: null, currency: 'USD' } });
    expect(run.summary.ttftP50).toBeGreaterThan(0);
    expect((await sql.list('dev-local', { purpose: 'benchmark' }))).toHaveLength(4);
    expect((await portal('POST', '/portal/api/benchmarks', { ...params, confirm: true })).statusCode).toBe(200);
  });
  it('stops on rate limiting instead of continuing to spend', async () => {
    let upstream = 0;
    const { portal } = await setup({ scenario: 'rate-limit', onRequest: () => { upstream++; } });
    const started = (await portal('POST', '/portal/api/benchmarks', { ...params, concurrency: 1, confirm: true })).json().run;
    const run = await waitFor(portal, started.id);
    expect(run).toMatchObject({ status: 'stopped', summary: { stopReason: 'http_429', attempts: 1, errors: { 429: 1 } } });
    expect(upstream).toBe(1);
  });
});

describe('multi-deployment benchmark suites', () => {
  const suite = { modelIds: ['mock-claude', 'mock-gpt'], requests: 2, concurrency: 1, maxOutputTokens: 64, prompt: 'short', budgetUsd: 1 };
  type Run = { id: string; status: string; params: { modelId: string; suiteId?: string; suiteMode?: string }; summary: { attempts: number; success: number; stopReason: string | null; ttftP50: number | null } };
  const settled = async (portal: Awaited<ReturnType<typeof setup>>['portal'], ids: string[]) => {
    for (let i = 0; i < 200; i++) {
      const runs = ((await portal('GET', '/portal/api/benchmarks')).json().runs as Run[]).filter(r => ids.includes(r.id));
      if (runs.every(r => r.status !== 'running' && (r.status !== 'completed' || r.summary.ttftP50 !== null))) return ids.map(id => runs.find(r => r.id === id)!);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('suite did not finish');
  };
  it('checks the summed worst case against one budget and names models without a price', async () => {
    let upstream = 0;
    const { portal } = await setup({ onRequest: () => { upstream++; } });
    const estimate = (await portal('POST', '/portal/api/benchmarks/estimate', { ...suite, mode: 'parallel' })).json();
    expect(estimate.models.map((m: { modelId: string }) => m.modelId)).toEqual(['mock-claude', 'mock-gpt']);
    expect(estimate.worstCaseUsd).toBeCloseTo(2 * 2 * (30 * 1 + 64 * 2) / 1e6, 10);
    const oneModel = estimate.models[0].worstCaseUsd;
    expect((await portal('POST', '/portal/api/benchmarks', { ...suite, mode: 'parallel', budgetUsd: oneModel * 1.5, confirm: true })).json().error.type).toBe('benchmark_over_budget');
    expect((await portal('POST', '/portal/api/benchmarks', { ...suite, mode: 'parallel', modelIds: ['mock-gpt', 'mock-gpt'], confirm: true })).statusCode).toBe(400);
    expect((await portal('POST', '/portal/api/benchmarks', { ...suite, mode: 'parallel' })).json().error.type).toBe('confirmation_required');
    const { portal: partial } = await setup({}, { prices: [{ ...price, baseModels: ['mock-gpt'] }] });
    const missing = (await partial('POST', '/portal/api/benchmarks', { ...suite, mode: 'parallel', confirm: true })).json().error;
    expect(missing).toMatchObject({ type: 'benchmark_no_price', message: expect.stringContaining('mock-claude') });
    expect(upstream).toBe(0);
  });
  it('runs every selected deployment at the same time in parallel mode', async () => {
    const order: string[] = [];
    const { portal, sql } = await setup({ delayMs: 5, onRequest: path => { order.push(path.endsWith('/messages') ? 'claude' : 'gpt'); } });
    const { runs } = (await portal('POST', '/portal/api/benchmarks', { ...suite, mode: 'parallel', confirm: true })).json() as { runs: Run[] };
    expect(runs).toHaveLength(2);
    expect(new Set(runs.map(r => r.params.suiteId)).size).toBe(1);
    expect(runs.every(r => r.params.suiteMode === 'parallel')).toBe(true);
    const done = await settled(portal, runs.map(r => r.id));
    expect(done.map(r => [r.params.modelId, r.status, r.summary.success])).toEqual([['mock-claude', 'completed', 2], ['mock-gpt', 'completed', 2]]);
    expect(new Set(order.slice(0, 2))).toEqual(new Set(['claude', 'gpt']));
    expect(await sql.list('dev-local', { purpose: 'benchmark' })).toHaveLength(4);
  });
  it('runs deployments one after another in sequential mode, and cancelling one cancels the rest', async () => {
    const order: string[] = [];
    const { portal } = await setup({ delayMs: 2, onRequest: path => { order.push(path.endsWith('/messages') ? 'claude' : 'gpt'); } });
    const { runs } = (await portal('POST', '/portal/api/benchmarks', { ...suite, mode: 'sequential', confirm: true })).json() as { runs: Run[] };
    await settled(portal, runs.map(r => r.id));
    expect(order).toEqual(['claude', 'claude', 'gpt', 'gpt']);
    order.length = 0;
    const { runs: second } = (await portal('POST', '/portal/api/benchmarks', { ...suite, requests: 50, mode: 'sequential', budgetUsd: 50, confirm: true })).json() as { runs: Run[] };
    expect((await portal('POST', '/portal/api/benchmarks', { ...suite, mode: 'sequential', confirm: true })).json().error.type).toBe('benchmark_running');
    await portal('POST', `/portal/api/benchmarks/${second[1]!.id}/cancel`);
    const done = await settled(portal, second.map(r => r.id));
    expect(done.map(r => r.status)).toEqual(['cancelled', 'cancelled']);
    expect(done[1]!.summary.attempts).toBe(0);
    expect(order.every(p => p === 'claude')).toBe(true);
  });
});

describe('request and response capture', () => {
  it('is on by default and stores redacted headers with full bodies, compressed, in the database', async () => {
    const { call, portal, db, capture } = await setup();
    await call('messages', { model: 'mock-claude', stream: true, max_tokens: 8, messages: [{ role: 'user', content: 'capture-sentinel-question' }] });
    await call('responses', { model: 'mock-gpt', input: 'second-capture-sentinel' });
    await settle(); await capture.flush();
    const rows = (await portal('GET', '/portal/api/requests')).json().data as { attempt_id: string; model_id: string }[];
    const messages = (await portal('GET', `/portal/api/requests/${rows.find(r => r.model_id === 'mock-claude')!.attempt_id}/capture`)).json().capture;
    expect(messages.request).toMatchObject({ method: 'POST', url: '/v1/messages', headers: { authorization: '[redacted]' } });
    expect(messages.request.body).toContain('capture-sentinel-question');
    expect(messages.upstreamRequest.url).toMatch(/\/v1\/messages$/);
    expect(messages.upstreamRequest.headers['anthropic-version']).toBe('2023-06-01');
    expect(messages.response).toMatchObject({ status: 200, stream: true, truncated: false });
    expect(messages.response.headers['x-ratelimit-remaining-tokens']).toBe('987654');
    expect(messages.response.body).toContain('event: message_stop');
    const responses = (await portal('GET', `/portal/api/requests/${rows.find(r => r.model_id === 'mock-gpt')!.attempt_id}/capture`)).json().capture;
    expect(responses.response.stream).toBe(false);
    expect(JSON.parse(responses.response.body).object).toBe('response');
    const stored = (await db.query('SELECT data FROM request_captures')).rows;
    expect(stored).toHaveLength(2);
    expect(stored.every(r => !Buffer.from(r.data as Uint8Array).toString('latin1').includes('capture-sentinel'))).toBe(true);
    expect((await portal('GET', '/portal/api/capture')).json()).toMatchObject({ enabled: true, storage: 'database', count: 2, failed: 0 });
  });

  it('stops capturing when switched off, remembers the setting, and clears only with confirmation', async () => {
    const { call, portal, db, capture, directory } = await setup();
    await call('responses', { model: 'mock-gpt', input: 'kept' });
    await settle(); await capture.flush();
    expect((await portal('POST', '/portal/api/capture/settings', { enabled: false })).json().enabled).toBe(false);
    await call('responses', { model: 'mock-gpt', input: 'not-captured' });
    await settle(); await capture.flush();
    expect(Number((await db.query('SELECT count(*)::int AS n FROM request_captures')).rows[0]!.n)).toBe(1);
    const newest = (await portal('GET', '/portal/api/requests?limit=1')).json().data[0];
    expect((await portal('GET', `/portal/api/requests/${newest.attempt_id}/capture`)).json().capture).toBeNull();
    expect((await CaptureStore.load({ db, settingsPath: join(directory, 'capture.json') })).enabled).toBe(false);
    expect((await portal('POST', '/portal/api/capture/clear', {})).statusCode).toBe(400);
    expect((await portal('POST', '/portal/api/capture/clear', { confirm: true })).json().count).toBe(0);
  });

  it('applies its own retention days and size cap, oldest first, without touching request records', async () => {
    const { call, portal, db, capture } = await setup();
    for (let i = 0; i < 4; i++) await call('responses', { model: 'mock-gpt', input: `c${i}` });
    await settle(); await capture.flush();
    const ids = (await db.query('SELECT attempt_id FROM request_captures ORDER BY created_at')).rows.map(r => String(r.attempt_id));
    await db.query("UPDATE request_captures SET created_at = now() - interval '10 days' WHERE attempt_id = $1", [ids[0]]);
    await db.query("UPDATE request_captures SET size_bytes = 40 * 1024 * 1024");
    const state = (await portal('POST', '/portal/api/capture/settings', { retentionDays: 7, maxBytes: 64 * 1024 * 1024 })).json();
    expect(state).toMatchObject({ retentionDays: 7, maxBytes: 64 * 1024 * 1024, count: 1, lastCleanup: { deleted: 3 } });
    expect((await db.query('SELECT attempt_id FROM request_captures')).rows.map(r => String(r.attempt_id))).toEqual([ids[3]]);
    expect((await portal('GET', '/portal/api/requests')).json().total).toBe(4);
    expect((await portal('POST', '/portal/api/capture/settings', { maxBytes: 1 })).statusCode).toBe(400);
    expect((await portal('POST', '/portal/api/capture/settings', { retentionDays: null, maxBytes: null })).json()).toMatchObject({ retentionDays: null, maxBytes: null, enabled: true });
  });

  it('is removed with ledger retention', async () => {
    const { call, capture, maintenance, db } = await setup();
    await call('responses', { model: 'mock-gpt', input: 'old' });
    await settle(); await capture.flush();
    await db.query("UPDATE attempts SET created_at = now() - interval '40 days'");
    await db.query("UPDATE request_captures SET created_at = now() - interval '40 days'");
    await maintenance.setRetention({ retentionDays: 30 });
    expect(await maintenance.applyRetention()).toBe(1);
    expect(Number((await db.query('SELECT count(*)::int AS n FROM request_captures')).rows[0]!.n)).toBe(0);
  });

  it('keeps the raw upstream error body in the capture while the client still gets a sanitized error', async () => {
    const { call, portal, capture } = await setup({ scenario: 'binding' });
    const r = await call('messages', { model: 'mock-claude', max_tokens: 8, messages: [{ role: 'user', content: 'x' }] });
    expect(r.body).not.toContain('private-message-secret');
    await settle(); await capture.flush();
    const id = (await portal('GET', '/portal/api/requests')).json().data[0].attempt_id;
    const c = (await portal('GET', `/portal/api/requests/${id}/capture`)).json().capture;
    expect(c.response.status).toBe(400);
    expect(c.response.body).toContain('private-message-secret');
  });
});
