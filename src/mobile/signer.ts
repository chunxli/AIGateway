import { createHash } from 'node:crypto';
import { GatewayError } from '../providers.ts';
import { SingleFlight } from '../single-flight.ts';
import type { Jwk } from '../auth/jwt.ts';

export const KEY_VAULT_SCOPE = 'https://vault.azure.net/.default';
const API = 'api-version=7.5';

interface Version { kid: string; jwk: Jwk; created: number }

/**
 * Signs ES256 JWTs with a non-exportable EC P-256 key in Azure Key Vault: the private key never
 * leaves the vault, and each token is one sign operation. Every enabled, unexpired version (newest
 * five) is published in the JWKS; tokens are signed with the newest version that has been
 * published for at least `activationDelayMs`, so verifiers that cache the JWKS already know a new
 * key before it is used. A new key's first version is used at once (nobody has an older one).
 */
export class KeyVaultSigner {
  private versions: Version[] = [];
  private loadedAt = 0;
  private readonly flight = new SingleFlight<string, Version[]>();
  private readonly keyUrl: string;
  private readonly token: (scope: string) => Promise<string>;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly activationDelayMs: number;
  private readonly refreshMs: number;
  constructor(keyUrl: string, token: (scope: string) => Promise<string>, options: { fetcher?: typeof fetch; now?: () => number; activationDelayMs?: number; refreshMs?: number } = {}) {
    this.keyUrl = keyUrl;
    this.token = token;
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
    this.activationDelayMs = options.activationDelayMs ?? 10 * 60_000;
    this.refreshMs = options.refreshMs ?? 5 * 60_000;
  }

  /** Public keys for the JWKS. */
  async keys(): Promise<Jwk[]> { return (await this.load()).map(v => v.jwk); }

  /** A compact JWS over `claims`, with the signing version's `kid`. */
  async sign(claims: Record<string, unknown>): Promise<string> {
    const versions = await this.load();
    const now = this.now();
    const active = versions.find(v => now - v.created >= this.activationDelayMs) ?? versions[versions.length - 1];
    if (!active) throw new GatewayError(503, 'signing_unavailable', 'No signing key is available');
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const input = `${b64({ alg: 'ES256', typ: 'JWT', kid: active.jwk.kid })}.${b64(claims)}`;
    const digest = createHash('sha256').update(input).digest('base64url');
    const result = await this.call(`${active.kid}/sign?${API}`, { method: 'POST', body: JSON.stringify({ alg: 'ES256', value: digest }) }) as { value?: unknown };
    const signature = typeof result.value === 'string' ? Buffer.from(result.value, 'base64url') : Buffer.alloc(0);
    if (signature.length !== 64) throw new GatewayError(503, 'signing_unavailable', 'Key Vault returned an unexpected signature');
    return `${input}.${signature.toString('base64url')}`;
  }

  private async load(): Promise<Version[]> {
    if (this.versions.length && this.now() - this.loadedAt < this.refreshMs) return this.versions;
    try {
      this.versions = await this.flight.run('versions', () => this.fetchVersions());
      this.loadedAt = this.now();
    } catch (e) {
      if (!this.versions.length) throw e;
      // A stale key list beats an outage; retry on the next call after a short pause.
      this.loadedAt = this.now() - this.refreshMs + 30_000;
    }
    return this.versions;
  }

  private async fetchVersions(): Promise<Version[]> {
    const now = this.now() / 1000;
    const listed: { kid: string; created: number }[] = [];
    let next: string | undefined = `${this.keyUrl}/versions?${API}&maxresults=25`;
    for (let page = 0; next && page < 10; page++) {
      const body = await this.call(next) as { value?: { kid?: unknown; attributes?: { enabled?: unknown; created?: unknown; exp?: unknown; nbf?: unknown } }[]; nextLink?: unknown };
      for (const v of body.value ?? []) {
        const a = v.attributes ?? {};
        if (typeof v.kid !== 'string' || a.enabled !== true || typeof a.created !== 'number') continue;
        if (typeof a.exp === 'number' && a.exp <= now) continue;
        if (typeof a.nbf === 'number' && a.nbf > now) continue;
        listed.push({ kid: v.kid, created: a.created * 1000 });
      }
      next = typeof body.nextLink === 'string' && body.nextLink.startsWith(`${new URL(this.keyUrl).origin}/`) ? body.nextLink : undefined;
    }
    listed.sort((a, b) => b.created - a.created);
    const versions: Version[] = [];
    for (const v of listed.slice(0, 5)) {
      const body = await this.call(`${v.kid}?${API}`) as { key?: { kty?: unknown; crv?: unknown; x?: unknown; y?: unknown } };
      const k = body.key ?? {};
      if ((k.kty !== 'EC' && k.kty !== 'EC-HSM') || k.crv !== 'P-256' || typeof k.x !== 'string' || typeof k.y !== 'string') continue;
      versions.push({ kid: v.kid, created: v.created, jwk: { kty: 'EC', crv: 'P-256', x: k.x, y: k.y, kid: v.kid.split('/').pop()!, use: 'sig', alg: 'ES256' } });
    }
    if (!versions.length) throw new GatewayError(503, 'signing_unavailable', 'The Key Vault key has no usable EC P-256 version');
    return versions;
  }

  private async call(url: string, init: { method?: string; body?: string } = {}): Promise<unknown> {
    if (!url.startsWith(`${new URL(this.keyUrl).origin}/`)) throw new GatewayError(503, 'signing_unavailable', 'Unexpected Key Vault URL');
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: init.method ?? 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${await this.token(KEY_VAULT_SCOPE)}`, 'content-type': 'application/json' },
        ...(init.body ? { body: init.body } : {}),
      });
    } catch (e) {
      if (e instanceof GatewayError) throw e;
      throw new GatewayError(503, 'signing_unavailable', 'Key Vault is unreachable');
    }
    if (!response.ok) throw new GatewayError(503, 'signing_unavailable', `Key Vault answered ${response.status}`);
    return response.json();
  }
}
