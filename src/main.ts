import { loadConfig } from './config.ts';
import { join } from 'node:path';
import { clientKey, credentialDirectory, localSecret } from './secrets.ts';
import { enableDpapiTokenCache } from './token-cache.ts';
import { createGateway, devAuthenticator } from './gateway.ts';
import { openDatabase, migrate, SqlLedger } from './db/ledger.ts';
import { restoreRequestSnapshot } from './db/recovery.ts';
import { startMock } from './testkit/mock.ts';
import { RealGuard } from './real-guard.ts';
import { CompatibilitySettings } from './compatibility-settings.ts';
import { loadPrices } from './pricing.ts';
import { LedgerSpool } from './db/spool.ts';
import { LedgerMaintenance } from './db/maintenance.ts';
import { InventoryService } from './inventory.ts';
import { AzureConnections, fileLoginPersistence } from './connections.ts';
import { ModelRegistry } from './model-registry.ts';
import { CostMonitor } from './costs.ts';
import { CaptureStore } from './capture.ts';
import { ModelOverrides } from './model-overrides.ts';
import { ModelCatalogStore } from './model-docs.ts';

const config = await loadConfig();
if (process.env.NODE_ENV === 'production') throw new Error('Local MVP cannot run as a production identity service');
let guard: RealGuard | undefined;
let db: Awaited<ReturnType<typeof openDatabase>> | undefined;
let mock: Awaited<ReturnType<typeof startMock>> | undefined;
let app: ReturnType<typeof createGateway> | undefined;
let stopping: Promise<void> | undefined;
const timers: NodeJS.Timeout[] = [];
const stop = () => stopping ??= (async () => {
  timers.forEach(clearInterval);
  try { await app?.close(); }
  finally {
    try { await mock?.close(); }
    finally { try { await db?.close(); } finally { await guard?.close(); } }
  }
})();
try {
  guard = config.mode === 'azure' ? await RealGuard.acquire() : undefined;
  // Default: durable embedded PGlite per mode; GATEWAY_DATA_DIR=memory keeps the old ephemeral behaviour.
  const dataSetting = process.env.GATEWAY_DATA_DIR || join('.local', `ledger-${config.mode}`);
  const databaseKind = process.env.DATABASE_URL ? 'postgresql' as const : dataSetting === 'memory' ? 'ephemeral' as const : 'pglite-file' as const;
  db = await openDatabase(process.env.DATABASE_URL || undefined, databaseKind === 'pglite-file' ? dataSetting : undefined);
  await migrate(db);
  const ledger = new SqlLedger(db);
  const restored = await restoreRequestSnapshot(join('.local', 'requests-recovery.json'), ledger, config.models);
  if (restored) console.log(`Recovered ${restored} local request records.`);
  mock = config.mode === 'mock' ? await startMock({ port: Number(new URL(config.models[0]!.endpoint).port) || 80 }) : undefined;
  const compatibilitySettings = await CompatibilitySettings.load(join('.local', 'compatibility-settings.json'));
  const prices = await loadPrices();
  const spool = new LedgerSpool(join('.local', `ledger-${config.mode}-spool.jsonl`));
  await spool.init();
  const replay = async () => { if (spool.pending) { const r = await spool.flush(ledger); if (r.written) console.log(`Replayed ${r.written} spooled request records (${r.remaining} remaining).`); } };
  await replay().catch(() => console.error('Spool replay failed; records stay in the spool.'));
  const maintenance = await LedgerMaintenance.load({ db, ledger, settingsPath: join('.local', 'ledger-settings.json'), backupDir: join('.local', 'backups'), label: config.mode });
  const purge = async () => { const n = await maintenance.applyRetention(); if (n) console.log(`Retention removed ${n} request records.`); };
  await purge().catch(() => console.error('Retention purge failed.'));
  timers.push(setInterval(() => { void replay().catch(() => {}); }, 60_000), setInterval(() => { void purge().catch(() => {}); }, 6 * 3600_000));
  timers.forEach(t => t.unref());
  // Azure features: per-subscription identities, Portal-added models, read-only inventory and cost.
  const azure = config.mode === 'azure';
  // Saved browser logins (opt-in) live in the user profile, encrypted with DPAPI; account records stay in .local.
  const tokenCacheDir = join(credentialDirectory, 'token-cache');
  const persistence = fileLoginPersistence(join('.local', 'login-records'), tokenCacheDir, azure && enableDpapiTokenCache(tokenCacheDir));
  const connections = azure ? await AzureConnections.load(config, join('.local', 'azure-connections.json'), undefined, persistence) : undefined;
  if (connections) void connections.restore().then(n => { if (n) console.log(`Restored ${n} saved browser logins.`); }).catch(() => {});
  const registry = azure ? await ModelRegistry.load(config, join('.local', 'models-added.json')) : undefined;
  const inventory = connections ? await InventoryService.load({ config, connections, db, settingsPath: join('.local', 'inventory-settings.json'), auditPath: join('.local', 'azure-writes.jsonl') }) : undefined;
  const costs = connections ? await CostMonitor.load(connections, join('.local', 'costs.json')) : undefined;
  if (costs) {
    const refreshCosts = () => { void costs.refresh().catch(() => {}); };
    refreshCosts();
    timers.push(setInterval(refreshCosts, 6 * 3600_000));
    timers.forEach(t => t.unref());
  }
  // After Portal-added models are merged, so their confirmed limits apply too.
  const catalog = await ModelCatalogStore.load(process.env.GATEWAY_MODEL_CATALOG ?? join('config', 'model-catalog.json'), join('.local', 'model-catalog.local.json'));
  const overrides = await ModelOverrides.load(config, join('.local', `model-settings-${config.mode}.json`), catalog.entries());
  const capture = await CaptureStore.load({ db, settingsPath: join('.local', 'capture-settings.json') });
  const cleanCaptures = async () => { const n = await capture.cleanup(); if (n) console.log(`Capture retention removed ${n} stored request bodies.`); };
  await cleanCaptures().catch(() => console.error('Capture cleanup failed.'));
  timers.push(setInterval(() => { void cleanCaptures().catch(() => {}); }, 3600_000));
  timers.forEach(t => t.unref());
  const secret = await localSecret();
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void stop().catch(() => { console.error('Shutdown failed'); process.exitCode = 1; });
  };
  app = createGateway({ config, guard, ledger, compatibilitySettings, prices, databaseKind, spool, maintenance, inventory, connections, registry, costs, capture, overrides, catalog, authenticator: devAuthenticator(secret), clientKey: clientKey(secret), logger: true, onShutdown: shutdown });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await app.listen({ host: '127.0.0.1', port: config.port });
  console.log(`AI Gateway local MVP on http://127.0.0.1:${config.port}; upstream=${config.mode}; ledger=${databaseKind === 'pglite-file' ? `PGlite (${dataSetting})` : databaseKind}`);
} catch {
  await stop();
  console.error('Startup failed: verify config, database, local credential protection, and port availability. No credentials logged.');
  process.exitCode = 1;
}
