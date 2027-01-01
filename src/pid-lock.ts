import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * A single-holder lock file that records the holder's PID. A lock left by a process that is gone is
 * reclaimed, so a start after a crash or power loss is not blocked. Windows reuses PIDs soon after a
 * reboot, so there a PID that now belongs to a program other than Node counts as gone too.
 *
 * Reclaiming moves the stale file aside under a unique name and checks it is still the file that was
 * inspected, so two processes reclaiming at once cannot delete the lock the other just created.
 */
export async function acquirePidLock(path: string, options: { reclaimWithoutPid: boolean; ownPidIsStale?: boolean; busy: (pid: number | null) => string }): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await writeFile(path, String(process.pid), { flag: 'wx', mode: 0o600 }); return; }
    catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e;
    }
    const seen = await readFile(path, 'utf8').catch(() => null);
    if (seen === null) continue; // Released meanwhile; try again.
    const pid = Number(seen.trim());
    const valid = Number.isSafeInteger(pid) && pid > 0;
    if (!valid && !options.reclaimWithoutPid) throw new Error(options.busy(null));
    // Our own PID in the file is a leftover when the caller tracks in-process holders itself: after a
    // reboot, or in a container where the Gateway is always PID 1, the old holder had the same PID.
    if (valid && (pid === process.pid ? !options.ownPidIsStale : await holderRunning(pid))) throw new Error(options.busy(pid));
    const aside = `${path}.${randomUUID()}.stale`;
    try { await rename(path, aside); } catch { continue; } // Another process reclaimed it first.
    const moved = await readFile(aside, 'utf8').catch(() => null);
    if (moved !== seen) {
      // A live lock was created between the check and the move: put it back untouched.
      await rename(aside, path).catch(() => {});
      throw new Error(options.busy(Number(moved?.trim()) || null));
    }
    await unlink(aside).catch(() => {});
  }
  throw new Error(options.busy(null));
}

async function holderRunning(pid: number): Promise<boolean> {
  try { process.kill(pid, 0); }
  catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'EPERM')) return false; }
  if (process.platform !== 'win32') return true;
  try {
    const { stdout } = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5000 });
    const image = /^"([^"]+)"/.exec(stdout.trim())?.[1];
    // Unknown output: assume the holder is alive rather than risk two writers.
    return image === undefined || /^node(\.exe)?$/i.test(image);
  } catch { return true; }
}
