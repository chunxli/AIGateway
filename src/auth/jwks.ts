import { SingleFlight } from '../single-flight.ts';
import type { Jwk } from './jwt.ts';

interface Entry { keys: Jwk[]; fetchedAt: number; lastForced: number }

/**
 * Caches each issuer's JWKS. Keys are refetched after `maxAgeMs`, and at most once per
 * `forcedRefreshMs` when a token names an unknown key (rotation), so invalid tokens cannot make the
 * Gateway hammer an issuer. Concurrent fetches of one URL are merged. Only https URLs are used.
 */
export class JwksCache {
  private readonly entries = new Map<string, Entry>();
  private readonly flight = new SingleFlight<string, Jwk[]>();
  private readonly fetcher: typeof fetch;
  private readonly maxAgeMs: number;
  private readonly forcedRefreshMs: number;
  private readonly now: () => number;
  constructor(options: { fetcher?: typeof fetch; maxAgeMs?: number; forcedRefreshMs?: number; now?: () => number } = {}) {
    this.fetcher = options.fetcher ?? fetch;
    this.maxAgeMs = options.maxAgeMs ?? 10 * 60_000;
    this.forcedRefreshMs = options.forcedRefreshMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  private readonly local = new Map<string, () => Promise<Jwk[]>>();
  /** Keys this process publishes itself: read directly instead of over HTTP. */
  serveLocally(url: string, keys: () => Promise<Jwk[]>): void { this.local.set(url, keys); }

  async keys(url: string): Promise<Jwk[]> {
    const local = this.local.get(url);
    if (local) return local();
    const entry = this.entries.get(url);
    if (entry && this.now() - entry.fetchedAt < this.maxAgeMs) return entry.keys;
    try { return await this.load(url); }
    catch (e) { if (entry) return entry.keys; throw e; } // A stale set beats an outage.
  }

  /** Refetch for an unknown key id, rate limited per URL. Returns the current keys either way. */
  async refresh(url: string): Promise<Jwk[]> {
    const local = this.local.get(url);
    if (local) return local();
    const entry = this.entries.get(url);
    if (entry && this.now() - entry.lastForced < this.forcedRefreshMs) return entry.keys;
    if (entry) entry.lastForced = this.now();
    try { return await this.load(url, true); }
    catch (e) { if (entry) return entry.keys; throw e; }
  }

  private load(url: string, forced = false): Promise<Jwk[]> {
    return this.flight.run(url, async () => {
      if (!url.startsWith('https://')) throw new Error('JWKS URL must use https');
      const r = await this.fetcher(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
      if (!r.ok) throw new Error(`JWKS fetch failed with ${r.status}`);
      const body = await r.json() as { keys?: unknown };
      if (!Array.isArray(body.keys)) throw new Error('JWKS has no keys array');
      const keys = body.keys.filter((k): k is Jwk => !!k && typeof k === 'object' && typeof (k as Jwk).kty === 'string').slice(0, 50);
      const previous = this.entries.get(url);
      this.entries.set(url, { keys, fetchedAt: this.now(), lastForced: forced ? this.now() : previous?.lastForced ?? 0 });
      return keys;
    });
  }
}
