import { ManagedIdentityCredential } from '@azure/identity';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, openDatabase, SqlLedger, type Database } from './db/ledger.ts';
import { LedgerSpool } from './db/spool.ts';
import { loadPrices } from './pricing.ts';
import { createOnlineGateway, loadOnlineConfig, managedIdentityTokens } from './online-app.ts';

// Online entry point (Azure Container Apps). Local development keeps using src/main.ts.
const POSTGRES_SCOPE = 'https://ossrdbms-aad.database.windows.net/.default';

let db: Database | undefined;
let app: ReturnType<typeof createOnlineGateway>['app'] | undefined;
const timers: NodeJS.Timeout[] = [];
let stopping: Promise<void> | undefined;
const stop = () => stopping ??= (async () => {
  timers.forEach(clearInterval);
  try { await app?.close(); } finally { await db?.close(); }
})();

try {
  const online = await loadOnlineConfig();
  const ledgerIdentity = new ManagedIdentityCredential({ clientId: online.identity.ledgerClientId ?? online.identity.inferenceClientId });
  const databaseToken = managedIdentityTokens(ledgerIdentity);
  // Passwordless: every new connection authenticates with a fresh Entra token for the managed identity.
  db = await openDatabase(online.databaseUrl, undefined, { password: () => databaseToken(POSTGRES_SCOPE) });
  await migrate(db);
  const ledger = new SqlLedger(db);
  // The container filesystem is not durable; the spool only bridges short database interruptions.
  const spool = new LedgerSpool(join(tmpdir(), 'aigw-ledger-spool.jsonl'));
  await spool.init();
  const replay = async () => { if (spool.pending) await spool.flush(ledger); };
  timers.push(setInterval(() => { void replay().catch(() => {}); }, 60_000));
  timers.forEach(t => t.unref());
  const built = createOnlineGateway(online, { db, ledger, spool, prices: await loadPrices(), logger: true });
  app = built.app;
  process.once('SIGTERM', () => { void stop().catch(() => { process.exitCode = 1; }); });
  process.once('SIGINT', () => { void stop().catch(() => { process.exitCode = 1; }); });
  await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT) || online.port });
  console.log(`AI Gateway online on port ${Number(process.env.PORT) || online.port}; ${online.models.length} models; ${online.issuers.length} trusted issuers`);
} catch (e) {
  await stop().catch(() => {});
  // Configuration errors are safe to show; anything else is reported without details.
  console.error(`Online startup failed: ${e instanceof Error && e.name === 'ZodError' ? e.message : 'check configuration, managed identity and database access'}`);
  process.exitCode = 1;
}
