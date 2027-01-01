import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import type { Attempt, Ledger } from './ledger.ts';

/**
 * Local fallback for ledger writes that failed or overflowed the in-memory queue. Each line holds one
 * attempt's metadata (never bodies or credentials). Replays are idempotent because attempt IDs are keys.
 */
export class LedgerSpool {
  private readonly path: string;
  private queue: Promise<unknown> = Promise.resolve();
  pending = 0;
  constructor(path: string) { this.path = path; }

  async init(): Promise<void> { this.pending = (await this.lines()).length; }

  append(attempt: Attempt): Promise<void> {
    const task = this.queue.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      // Keep the original time; a replay must not restamp the attempt with the replay time.
      const stamped = attempt.createdAt ? attempt : { ...attempt, createdAt: new Date().toISOString() };
      await appendFile(this.path, JSON.stringify(stamped) + '\n', { mode: 0o600 });
      this.pending++;
    });
    this.queue = task.catch(() => {});
    return task;
  }

  /** Writes spooled attempts to the ledger; lines that still fail stay in the spool. */
  flush(ledger: Ledger): Promise<{ written: number; remaining: number }> {
    const task = this.queue.then(async () => {
      const lines = await this.lines();
      if (!lines.length) { this.pending = 0; return { written: 0, remaining: 0 }; }
      const remaining: string[] = [];
      let written = 0;
      for (const [index, line] of lines.entries()) {
        let attempt: Attempt;
        try { attempt = JSON.parse(line) as Attempt; } catch { continue; }
        try { await ledger.record(attempt); written++; }
        catch (e) {
          // An unreachable ledger fails every row: stop instead of waiting out a timeout per row while
          // new writes queue up behind this flush. A row the database rejects stays and the rest go on.
          if (!rowError(e)) { remaining.push(...lines.slice(index)); break; }
          remaining.push(line);
        }
      }
      const temp = `${this.path}.${randomUUID()}.tmp`;
      if (remaining.length) { await writeFile(temp, remaining.join('\n') + '\n', { mode: 0o600 }); await rename(temp, this.path); }
      else await unlink(this.path).catch(() => {});
      this.pending = remaining.length;
      return { written, remaining: remaining.length };
    });
    this.queue = task.catch(() => {});
    return task;
  }

  private async lines(): Promise<string[]> {
    try { return (await readFile(this.path, 'utf8')).split('\n').filter(Boolean); }
    catch (e) { if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return []; throw e; }
  }
}

/** A SQLSTATE error about the row itself, as opposed to a connection, timeout or shutdown problem. */
function rowError(e: unknown): boolean {
  const code = e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' ? e.code : '';
  return /^[0-9A-Z]{5}$/.test(code) && !/^(08|53|57|58)/.test(code);
}
