import { randomUUID } from 'node:crypto';
import { rename, unlink, writeFile } from 'node:fs/promises';

const writing = new Map<string, Promise<unknown>>();

/**
 * Replaces a file in one step: a crash leaves the old or the new content, never a truncated file.
 * Writes to one path run one after another (Windows refuses concurrent renames onto one file), and a
 * briefly locked target, for example by antivirus or the search indexer, is retried.
 */
export function writeFileAtomic(path: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
  const result = (writing.get(path) ?? Promise.resolve()).then(() => replace(path, data, mode));
  const tail = result.catch(() => {});
  writing.set(path, tail);
  void tail.then(() => { if (writing.get(path) === tail) writing.delete(path); });
  return result;
}

async function replace(path: string, data: string | Uint8Array, mode: number): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { mode, flag: 'wx' });
    for (let attempt = 0; ; attempt++) {
      try { await rename(temp, path); return; }
      catch (e) {
        const code = e instanceof Error && 'code' in e ? e.code : undefined;
        if (attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw e;
        await new Promise(resolve => setTimeout(resolve, 25 * 2 ** attempt));
      }
    }
  } catch (e) {
    await unlink(temp).catch(() => {});
    throw e;
  }
}

/**
 * Runs tasks one at a time in call order. Settings objects run their whole read-modify-write in
 * here, so two overlapping saves both build on the latest state instead of one losing the other.
 */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(task: () => Promise<T> | T): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.catch(() => {});
    return result;
  }
}
