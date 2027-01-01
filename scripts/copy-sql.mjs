// Copies the SQL migrations next to the compiled ledger module (dist/src/db), which reads them at startup.
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';

mkdirSync('dist/src/db', { recursive: true });
for (const file of readdirSync('src/db').filter(f => f.endsWith('.sql'))) copyFileSync(`src/db/${file}`, `dist/src/db/${file}`);
