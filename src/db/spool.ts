import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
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
      await appendFile(this.path, JSON.stringify(attempt) + '\n', { mode: 0o600 });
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
      for (const line of lines) {
        let attempt: Attempt;
        try { attempt = JSON.parse(line) as Attempt; } catch { continue; }
        try { await ledger.record(attempt); written++; } catch { remaining.push(line); }
      }
      const temp = `${this.path}.tmp`;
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
