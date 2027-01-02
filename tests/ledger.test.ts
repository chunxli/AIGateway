import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { migrate, openDatabase, postgresTarget, SqlLedger } from '../src/db/ledger.ts';
import { restoreRequestSnapshot } from '../src/db/recovery.ts';
import { loadConfig } from '../src/config.ts';

it('migrates repeatedly, records idempotently and scopes response affinity to its caller', async () => {
  const db = await openDatabase();
  try {
    await migrate(db); await migrate(db);
    const ledger = new SqlLedger(db);
    const a = { requestId: randomUUID(), attemptId: randomUUID(), caller: 'alice', model: (await loadConfig()).models[0]!, status: 'cancelled', httpStatus: 200, errorCode: 'cancelled', upstreamRequestId: null, ttfbMs: 1, firstContentMs: null, durationMs: 3, completeness: 'unknown', usage: { input: null, output: null, cachedInput: null, cacheCreation: null, reasoning: null }, purpose: 'inference' as const };
    await ledger.record(a); await ledger.record(a);
    expect(await ledger.list('alice')).toHaveLength(1);
    expect(await ledger.list('bob')).toHaveLength(0);
    expect((await ledger.list('alice'))[0]?.usage).toEqual(a.usage);
    expect((await ledger.list('alice'))[0]?.thinking).toBeNull();
    const thinking = { clientMode: 'adaptive', policy: 'gateway_drop_block' as const, recoveryEnabled: true, droppedThinking: 2, transformations: { 'thinking_dropped:prefix_binding_mismatch': 2 } };
    await ledger.record({ ...a, attemptId: randomUUID(), caller: 'carol', requestId: randomUUID(), thinking });
    expect((await ledger.list('carol'))[0]?.thinking).toEqual(thinking);
    expect((await db.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(r => r.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await ledger.bind('resp', 'alice', 'model', 'route');
    expect(await ledger.affinity('resp', 'alice')).toMatchObject({ model_id: 'model', route_key: 'route' });
    expect(await ledger.affinity('resp', 'bob')).toBeUndefined();
  } finally { await db.close(); }
});

it('applies only migrations not yet recorded, each in its own transaction', async () => {
  const db = await openDatabase();
  try {
    await migrate(db);
    // A recorded migration must not run again: dropping a table it created proves it is skipped.
    await db.exec('DROP TABLE request_captures');
    await migrate(db);
    expect((await db.query("SELECT to_regclass('request_captures') AS t")).rows[0]?.t).toBeNull();
    // An unrecorded one runs again and is recorded.
    await db.exec('DELETE FROM schema_migrations WHERE version = 5');
    await migrate(db);
    expect((await db.query("SELECT to_regclass('request_captures') AS t")).rows[0]?.t).not.toBeNull();
    // A failing script leaves nothing behind.
    await expect(db.transaction('CREATE TABLE half_applied (x int); SELECT broken_syntax(;')).rejects.toThrow();
    expect((await db.query("SELECT to_regclass('half_applied') AS t")).rows[0]?.t).toBeNull();
  } finally { await db.close(); }
});

const attempt = async (caller: string, createdAt?: string) => ({ requestId: randomUUID(), attemptId: randomUUID(), caller, model: (await loadConfig()).models[0]!, status: 'success', httpStatus: 200, errorCode: null, upstreamRequestId: null, ttfbMs: 1, firstContentMs: 2, durationMs: 3, completeness: 'complete', usage: { input: 1, output: 1, cachedInput: null, cacheCreation: null, reasoning: null }, purpose: 'inference' as const, createdAt });
it('persists a local PGlite ledger across restarts and a killed writer, with a single-writer lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-pglite-'));
  const dataDir = join(directory, 'ledger');
  try {
    const first = await openDatabase(undefined, dataDir);
    await migrate(first);
    await new SqlLedger(first).record(await attempt('alice'));
    await expect(openDatabase(undefined, dataDir)).rejects.toThrow('in use');
    await first.close();
    // A writer killed without closing must not lose committed rows or leave the folder locked.
    const script = `import { openDatabase, migrate, SqlLedger } from ${JSON.stringify(pathToFileURL(resolve('src/db/ledger.ts')).href)};
      import { loadConfig } from ${JSON.stringify(pathToFileURL(resolve('src/config.ts')).href)};
      const db = await openDatabase(undefined, ${JSON.stringify(dataDir)}); await migrate(db);
      const model = (await loadConfig()).models[0];
      await new SqlLedger(db).record({ requestId: crypto.randomUUID(), attemptId: crypto.randomUUID(), caller: 'alice', model, status: 'success', httpStatus: 200, errorCode: null, upstreamRequestId: null, ttfbMs: 1, firstContentMs: 2, durationMs: 3, completeness: 'complete', usage: {}, purpose: 'inference' });
      console.log('written'); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((done, fail) => { child.stdout!.on('data', d => { if (String(d).includes('written')) done(); }); child.on('exit', () => fail(new Error('writer exited early'))); });
    child.kill('SIGKILL');
    await once(child, 'exit');
    const reopened = await openDatabase(undefined, dataDir);
    try {
      await migrate(reopened);
      expect(await new SqlLedger(reopened).list('alice')).toHaveLength(2);
    } finally { await reopened.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30000);
it('lists by time range and limit', async () => {
  const db = await openDatabase();
  try {
    await migrate(db);
    const ledger = new SqlLedger(db);
    for (const at of ['2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z', '2026-12-24T00:00:00Z']) await ledger.record(await attempt('alice', at));
    expect(await ledger.list('alice', { since: new Date('2026-12-15T00:00:00Z') })).toHaveLength(2);
    expect(await ledger.list('alice', { limit: 1 })).toMatchObject([{ model_id: expect.any(String) }]);
    expect(await ledger.list('alice', { limit: 0 })).toHaveLength(1);
  } finally { await db.close(); }
});
it('upgrades a version 1 database without losing existing attempts', async () => {
  const db = await openDatabase();
  try {
    await db.exec(await readFile(new URL('../src/db/001-initial.sql', import.meta.url), 'utf8'));
    const requestId = randomUUID(), attemptId = randomUUID();
    await db.query('INSERT INTO requests(request_id,caller) VALUES ($1,$2)', [requestId, 'alice']);
    await db.query(`INSERT INTO attempts(attempt_id,request_id,model_id,resource,deployment,protocol,status,duration_ms,completeness,usage,purpose) VALUES ($1,$2,'m','r','d','messages','success',1,'unknown','{}','inference')`, [attemptId, requestId]);
    await migrate(db);
    expect(await new SqlLedger(db).list('alice')).toMatchObject([{ attempt_id: attemptId, thinking: null }]);
  } finally { await db.close(); }
});
it('restores a validated local request snapshot once and keeps original timestamps', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-ledger-recovery-'));
  const path = join(directory, 'snapshot.json');
  const db = await openDatabase();
  try {
    const config = await loadConfig();
    const model = config.models[0]!;
    const row = {
      request_id: randomUUID(), attempt_id: randomUUID(), model_id: model.id, resource: model.resource,
      deployment: model.deployment, model_version: model.version, protocol: model.protocol,
      status: 'failed', http_status: 400, error_code: 'upstream_rejected', upstream_request_id: null,
      ttfb_ms: null, first_content_ms: null, duration_ms: 10, completeness: 'unknown',
      usage: { input: null, output: null, cachedInput: null, cacheCreation: null, reasoning: null },
      purpose: 'acceptance', created_at: '2026-12-25T10:00:00.000Z',
    };
    const withThinking = { ...row, request_id: randomUUID(), attempt_id: randomUUID(), created_at: '2026-12-25T09:00:00.000Z', thinking: { clientMode: 'omitted', policy: 'none', recoveryEnabled: false, droppedThinking: null, transformations: null } };
    await writeFile(path, JSON.stringify([row, withThinking]));
    await migrate(db);
    const ledger = new SqlLedger(db);
    expect(await restoreRequestSnapshot(path, ledger, config.models)).toBe(2);
    expect(await ledger.list('dev-local')).toMatchObject([{ attempt_id: row.attempt_id, request_id: row.request_id, model_id: model.id, status: 'failed', thinking: null }, { attempt_id: withThinking.attempt_id, thinking: withThinking.thinking }]);
    const restored = (await ledger.list('dev-local'))[0]!;
    expect(new Date(restored.created_at as string).toISOString()).toBe(row.created_at);
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await restoreRequestSnapshot(path, ledger, config.models)).toBe(0);
  } finally {
    await db.close();
    await rm(directory, { recursive: true });
  }
});

it('keeps the Entra token function as the PostgreSQL password instead of the URL\'s empty password', async () => {
  // pg's own option merging (CommonJS internals, no typings of their own).
  const ConnectionParameters = createRequire(import.meta.url)('pg/lib/connection-parameters.js') as new (config: unknown) => unknown;
  const token = async () => 'entra-token';
  const target = postgresTarget('postgresql://aigw-id-runtime@db.example.com:5432/aigw?sslmode=verify-full', token);
  const params = new ConnectionParameters(target) as unknown as { user: string; password: unknown; database: string; host: string; port: number; ssl: unknown };
  expect(params.password).toBe(token);
  expect({ user: params.user, database: params.database, host: params.host, port: params.port }).toEqual({ user: 'aigw-id-runtime', database: 'aigw', host: 'db.example.com', port: 5432 });
  expect(params.ssl).toEqual({ rejectUnauthorized: true, servername: 'db.example.com' });
  // Without a token function the URL is used as is.
  expect(postgresTarget('postgresql://u:p@h/db')).toEqual({ connectionString: 'postgresql://u:p@h/db' });
});
