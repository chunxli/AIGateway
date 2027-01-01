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
let app: Awaited<ReturnType<typeof createOnlineGateway>>['app'] | undefined;
let settings: Awaited<ReturnType<typeof createOnlineGateway>>['settings'] | undefined;
const timers: NodeJS.Timeout[] = [];
let stopping: Promise<void> | undefined;
const stop = () => stopping ??= (async () => {
  timers.forEach(clearInterval);
  settings?.stop();
  try { await app?.close(); } finally { await db?.close(); }
})();

// Which startup step failed; reported with the error's class and code only, never its message.
let stage = 'configuration';
try {
  const online = await loadOnlineConfig();
  stage = 'database connection';
  const ledgerIdentity = new ManagedIdentityCredential({ clientId: online.identity.ledgerClientId ?? online.identity.inferenceClientId });
  const databaseToken = managedIdentityTokens(ledgerIdentity);
  // Passwordless: every new connection authenticates with a fresh Entra token for the managed identity.
  db = await openDatabase(online.databaseUrl, undefined, { password: () => databaseToken(POSTGRES_SCOPE) });
  await db.query('SELECT 1');
  stage = 'database migration';
  await migrate(db);
  stage = 'startup';
  const ledger = new SqlLedger(db);
  // The container filesystem is not durable; the spool only bridges short database interruptions.
  const spool = new LedgerSpool(join(tmpdir(), 'aigw-ledger-spool.jsonl'));
  await spool.init();
  const replay = async () => { if (spool.pending) await spool.flush(ledger); };
  timers.push(setInterval(() => { void replay().catch(() => {}); }, 60_000));
  timers.forEach(t => t.unref());
  const built = await createOnlineGateway(online, { db, ledger, spool, prices: await loadPrices(), logger: true });
  app = built.app;
  // Portal edits reach every replica within one poll.
  settings = built.settings;
  settings.start(15_000, () => console.error(JSON.stringify({ code: 'settings_poll_failed' })));
  process.once('SIGTERM', () => { void stop().catch(() => { process.exitCode = 1; }); });
  process.once('SIGINT', () => { void stop().catch(() => { process.exitCode = 1; }); });
  stage = 'listen';
  await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT) || online.port });
  console.log(`AI Gateway online on port ${Number(process.env.PORT) || online.port}; ${online.models.length} models; ${online.issuers.length} trusted issuers`);
} catch (e) {
  await stop().catch(() => {});
  // Configuration errors are safe to show; otherwise only the step and the error's class or code
  // (for example a PostgreSQL SQLSTATE), which carry no credentials or data.
  const code = e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(e.code) ? e.code : undefined;
  const kind = e instanceof Error ? e.name : typeof e;
  console.error(e instanceof Error && e.name === 'ZodError'
    ? `Online startup failed (configuration): ${e.message}`
    : `Online startup failed at ${stage}: ${kind}${code ? ` ${code}` : ''}`);
  process.exitCode = 1;
}
