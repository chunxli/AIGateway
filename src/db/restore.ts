// Restores a ledger backup into a NEW PGlite folder. Stop the Gateway, restore, then point
// GATEWAY_DATA_DIR at the new folder (or swap folders). Never overwrites an existing folder.
import { access, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const [backup, target] = process.argv.slice(2);
if (!backup || !target) throw new Error('Usage: npm run ledger:restore -- <backup.tar.gz> <new-data-folder>');
if (await access(target).then(() => true, () => false)) throw new Error(`Target ${target} already exists; choose a new folder`);
const db = new PGlite(target, { loadDataDir: new Blob([await readFile(backup)]) });
await db.waitReady;
const rows = (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM attempts')).rows[0]?.n ?? 0;
await db.close();
console.log(`Restored ${rows} attempts into ${target}`);
