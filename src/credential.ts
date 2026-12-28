import { localSecret } from './secrets.ts';

// stdout is intentionally consumed by the client's credential command, not ordinary logs.
process.stdout.write(await localSecret());
