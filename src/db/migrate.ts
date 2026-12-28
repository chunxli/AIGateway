import { openDatabase, migrate } from './ledger.ts';

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to a PostgreSQL database to persist migrations');
const db = await openDatabase(process.env.DATABASE_URL);
try { await migrate(db); console.log('Migration 1 applied'); } finally { await db.close(); }
