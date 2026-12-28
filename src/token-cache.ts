import { useIdentityPlugin } from '@azure/identity';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dpapi } from './secrets.ts';

interface CacheContext { cacheHasChanged: boolean; tokenCache: { serialize(): string; deserialize(cache: string): void } }
type Protect = (value: string, decrypt: boolean) => Promise<string>;

const memory = new Map<string, string>();
const queues = new Map<string, Promise<void>>();
let registered: string | null = null;

/** File for one MSAL cache name; names come from connection IDs and Azure Identity suffixes. */
const fileFor = (directory: string, name: string) => join(directory, `${name.replace(/[^a-z0-9.-]/gi, '_')}.dpapi`);

/**
 * MSAL cache plugin that keeps each named token cache in its own file, encrypted with Windows DPAPI
 * for the current user. Used only when the user opts in to keeping browser logins across restarts.
 */
export function cachePlugin(directory: string, name: string, protect: Protect = dpapi) {
  const file = fileFor(directory, name);
  return {
    async beforeCacheAccess(context: CacheContext): Promise<void> {
      if (!memory.has(file)) {
        let value = '';
        try { value = await protect(await readFile(file, 'utf8'), true); }
        catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) await unlink(file).catch(() => {}); }
        memory.set(file, value);
      }
      const value = memory.get(file);
      if (value) context.tokenCache.deserialize(value);
    },
    async afterCacheAccess(context: CacheContext): Promise<void> {
      if (!context.cacheHasChanged) return;
      const value = context.tokenCache.serialize();
      memory.set(file, value);
      // Writes for one file are serialised so an older cache never replaces a newer one.
      const write = (queues.get(file) ?? Promise.resolve()).then(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const temp = `${file}.tmp`;
        await writeFile(temp, await protect(value, false), { mode: 0o600 });
        await rename(temp, file);
      }).catch(() => { /* the in-memory cache keeps working; the login is simply not kept */ });
      queues.set(file, write);
      await write;
    },
  };
}

/** Registers the DPAPI cache with Azure Identity once per process. Windows only. */
export function enableDpapiTokenCache(directory: string): boolean {
  if (process.platform !== 'win32') return false;
  if (registered) return registered === directory;
  registered = directory;
  useIdentityPlugin(context => {
    (context as { cachePluginControl: { setPersistence(factory: (options?: { name?: string }) => Promise<unknown>): void } })
      .cachePluginControl.setPersistence(async options => cachePlugin(directory, options?.name ?? 'msal.cache'));
  });
  return true;
}

/** Deletes every cache file that belongs to one cache base name (both CAE and non-CAE). */
export async function forgetTokenCache(directory: string, baseName: string): Promise<void> {
  let names: string[] = [];
  try { names = await readdir(directory); } catch { return; }
  const prefix = `${baseName}.`;
  for (const n of names.filter(n => n.startsWith(prefix) && n.endsWith('.dpapi'))) {
    const file = join(directory, n);
    memory.delete(file);
    await unlink(file).catch(() => {});
  }
}
