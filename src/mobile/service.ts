import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { X509Certificate } from 'node:crypto';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Database } from '../db/ledger.ts';
import { GatewayError } from '../providers.ts';
import { Buckets } from '../usage-policy.ts';
import { mobileIssuer } from '../auth/issuers.ts';
import type { Jwk } from '../auth/jwt.ts';
import { AttestError, challengeForms, decodeBase64, verifyAssertion, verifyAttestation, type AttestEnvironment } from './app-attest.ts';
import type { KeyVaultSigner } from './signer.ts';
import type { MobileApp } from './settings.ts';

/** Public routes of the mobile token service; the request hook admits them without credentials. */
export const MOBILE_ROUTES = [
  'POST /mobile/v1/app-attest/challenge', 'POST /mobile/v1/app-attest/register', 'POST /mobile/v1/token', 'GET /mobile/v1/jwks.json',
] as const;

const CHALLENGE_SECONDS = 300;
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** Requests per minute. Per replica, like the other rate limits. */
const LIMITS = { challengeIp: 30, registerIp: 10, registerKey: 5, tokenIp: 60, tokenKey: 10 } as const;
const BAN_CACHE_MS = 60_000;

export interface MobileServiceOptions {
  db: Database;
  origin: string;
  apps: () => readonly MobileApp[];
  signer: (keyVaultKeyId: string) => KeyVaultSigner;
  now?: () => number;
  /** Tests only: a root other than Apple's. */
  attestRoot?: X509Certificate;
}

const hashOf = (challenge: string) => createHash('sha256').update(challenge, 'utf8').digest('hex');
const invalid = (message: string) => new GatewayError(400, 'invalid_request', message);
const denied = (code: string, message: string) => new GatewayError(401, code, message);

/**
 * Gateway tokens for app installations that prove themselves with Apple App Attest: a single-use
 * challenge, a one-time attestation of the installation's key (which gets a random, stable `sub`),
 * then an assertion per token with a strictly increasing counter. Nothing personal is received or
 * stored. Tokens are ES256 JWTs signed in Key Vault and verified by the "mobile" trusted issuers.
 */
export class MobileTokenService {
  private readonly o: MobileServiceOptions;
  private readonly buckets = new Buckets();
  private readonly bans = new Map<string, { banned: boolean; at: number }>();
  private lastSweep = 0;
  constructor(options: MobileServiceOptions) { this.o = options; }
  private now() { return (this.o.now ?? Date.now)(); }

  /** Public keys of every configured signing key, for the JWKS and local verification. */
  async jwks(): Promise<Jwk[]> {
    const urls = [...new Set(this.o.apps().map(a => a.keyVaultKeyId))];
    const sets = await Promise.all(urls.map(u => this.o.signer(u).keys()));
    return sets.flat();
  }

  /** Inference check for mobile principals: 401 once the installation is banned or removed (cached briefly). */
  async checkSubject(subject: string): Promise<void> {
    const now = this.now();
    let entry = this.bans.get(subject);
    if (!entry || now - entry.at > BAN_CACHE_MS) {
      const row = (await this.o.db.query('SELECT banned_at FROM attest_keys WHERE sub = $1', [subject])).rows[0];
      entry = { banned: !row || row.banned_at !== null, at: now };
      this.bans.set(subject, entry);
      if (this.bans.size > 50_000) this.bans.clear();
    }
    if (entry.banned) throw new GatewayError(403, 'installation_blocked', 'This app installation is blocked');
  }

  register(app: FastifyInstance): void {
    const config = { bodyLimit: 64 * 1024 };
    app.post('/mobile/v1/app-attest/challenge', config, async (request, reply) => {
      this.limit(`ci:${clientIp(request)}`, LIMITS.challengeIp);
      const challenge = randomBytes(32).toString('base64url');
      await this.o.db.query('INSERT INTO attest_challenges (hash, expires_at) VALUES ($1, $2)', [hashOf(challenge), new Date(this.now() + CHALLENGE_SECONDS * 1000)]);
      reply.header('cache-control', 'no-store');
      return { challenge, expiresIn: CHALLENGE_SECONDS };
    });

    app.post('/mobile/v1/app-attest/register', config, async (request, reply) => {
      const body = fields(request.body, ['keyId', 'attestation', 'challenge']);
      this.limit(`ri:${clientIp(request)}`, LIMITS.registerIp);
      const keyId = decodeBase64(body.keyId, 32);
      const attestation = decodeBase64(body.attestation, 48 * 1024);
      if (!keyId || keyId.length !== 32) throw invalid('keyId must be the base64 key identifier');
      if (!attestation) throw invalid('attestation must be base64');
      const key = keyId.toString('base64');
      this.limit(`rk:${key}`, LIMITS.registerKey);
      await this.consume(body.challenge);
      const apps = this.o.apps();
      let attested;
      try { attested = verifyAttestation({ keyId, attestation, challenge: body.challenge, appIdentifiers: apps.map(a => a.appIdentifier), ...(this.o.attestRoot ? { root: this.o.attestRoot } : {}), now: new Date(this.now()) }); }
      catch (e) { if (e instanceof AttestError) throw denied('attestation_invalid', e.message); throw e; }
      const mobile = apps.find(a => a.appIdentifier === attested.appIdentifier)!;
      if (!mobile.environments[attested.environment]) throw denied('environment_not_allowed', `${attested.environment} installations of this app are not accepted`);
      const sub = `install_${randomBytes(16).toString('base64url')}`;
      const rows = (await this.o.db.query(`INSERT INTO attest_keys (key_id, mobile_app, environment, public_key, counter, receipt, sub)
        VALUES ($1, $2, $3, $4, 0, $5, $6) ON CONFLICT (key_id) DO NOTHING RETURNING key_id`,
        [key, mobile.id, attested.environment, attested.publicKey, attested.receipt.toString('base64'), sub])).rows;
      if (!rows.length) throw new GatewayError(409, 'key_already_registered', 'This key is already registered; request a token with it');
      reply.header('cache-control', 'no-store');
      return { registered: true };
    });

    app.post('/mobile/v1/token', config, async (request, reply) => {
      const body = fields(request.body, ['keyId', 'assertion', 'challenge']);
      this.limit(`ti:${clientIp(request)}`, LIMITS.tokenIp);
      const keyId = decodeBase64(body.keyId, 32);
      const assertion = decodeBase64(body.assertion, 4096);
      if (!keyId || keyId.length !== 32) throw invalid('keyId must be the base64 key identifier');
      if (!assertion) throw invalid('assertion must be base64');
      const key = keyId.toString('base64');
      this.limit(`tk:${key}`, LIMITS.tokenKey);
      const row = (await this.o.db.query('SELECT mobile_app, environment, public_key, counter, sub, banned_at FROM attest_keys WHERE key_id = $1', [key])).rows[0];
      if (!row) throw denied('key_not_registered', 'Register this key with an attestation first');
      if (row.banned_at !== null) throw new GatewayError(403, 'installation_blocked', 'This app installation is blocked');
      await this.consume(body.challenge);
      const mobile = this.o.apps().find(a => a.id === row.mobile_app);
      const environment = mobile?.environments[String(row.environment) as AttestEnvironment];
      if (!mobile || !environment) throw denied('environment_not_allowed', 'This app installation is no longer accepted');
      let counter: number;
      try { counter = verifyAssertion({ assertion, clientData: challengeForms(body.challenge), publicKey: String(row.public_key), appIdentifier: mobile.appIdentifier, previousCounter: Number(row.counter) }); }
      catch (e) { if (e instanceof AttestError) throw denied('assertion_invalid', e.message); throw e; }
      // Only if still higher: two requests racing with one assertion cannot both get a token.
      const updated = (await this.o.db.query('UPDATE attest_keys SET counter = $2, last_used_at = now() WHERE key_id = $1 AND counter < $2 AND banned_at IS NULL RETURNING sub', [key, counter])).rows;
      if (!updated.length) throw denied('assertion_invalid', 'Assertion counter did not increase');
      const iat = Math.floor(this.now() / 1000), exp = iat + mobile.tokenTtlSeconds;
      const token = await this.o.signer(mobile.keyVaultKeyId).sign({
        iss: mobileIssuer(this.o.origin, environment.appId), aud: this.o.origin, sub: String(row.sub), iat, exp, jti: randomUUID(), client: mobile.id,
      });
      reply.header('cache-control', 'no-store');
      return { token, expiresAt: new Date(exp * 1000).toISOString() };
    });

    app.get('/mobile/v1/jwks.json', async (_request, reply) => {
      reply.header('cache-control', 'public, max-age=300');
      return { keys: await this.jwks() };
    });
  }

  /** Recent installations for administrators; `search` matches a key ID or sub exactly. */
  async list(search?: string): Promise<Record<string, unknown>[]> {
    const rows = search
      ? (await this.o.db.query('SELECT * FROM attest_keys WHERE key_id = $1 OR sub = $1', [search])).rows
      : (await this.o.db.query('SELECT * FROM attest_keys ORDER BY created_at DESC LIMIT 200')).rows;
    const iso = (v: unknown) => v instanceof Date ? v.toISOString() : v === null ? null : String(v);
    return rows.map(r => ({ keyId: r.key_id, mobileApp: r.mobile_app, environment: r.environment, sub: r.sub, counter: Number(r.counter),
      createdAt: iso(r.created_at), lastUsedAt: iso(r.last_used_at), bannedAt: iso(r.banned_at), banReason: r.ban_reason ?? null }));
  }

  /** Blocks or unblocks an installation by key ID or sub; returns whether one was found. */
  async setBlocked(target: string, blocked: boolean, reason: string): Promise<boolean> {
    const rows = (await this.o.db.query(`UPDATE attest_keys SET banned_at = CASE WHEN $2 THEN now() ELSE NULL END, ban_reason = CASE WHEN $2 THEN $3 ELSE NULL END
      WHERE key_id = $1 OR sub = $1 RETURNING sub`, [target, blocked, reason.slice(0, 200)])).rows;
    for (const r of rows) this.bans.delete(String(r.sub));
    return rows.length > 0;
  }

  private limit(key: string, perMinute: number): void {
    const now = this.now();
    if (now - this.lastSweep > 60_000) { this.buckets.sweep(now); this.lastSweep = now; }
    const wait = this.buckets.take(key, perMinute, now);
    if (wait) throw new GatewayError(429, 'rate_limited', 'Too many requests; retry later', { retryAfter: wait });
  }

  /** Marks a challenge used: 409 when already used, 401 when unknown or expired. */
  private async consume(challenge: string): Promise<void> {
    const hash = hashOf(challenge);
    const now = new Date(this.now());
    const rows = (await this.o.db.query('UPDATE attest_challenges SET used_at = $2 WHERE hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING hash', [hash, now])).rows;
    if (rows.length) return;
    const row = (await this.o.db.query('SELECT used_at FROM attest_challenges WHERE hash = $1', [hash])).rows[0];
    if (row && row.used_at !== null) throw new GatewayError(409, 'challenge_used', 'This challenge was already used; request a new one');
    throw denied('challenge_invalid', 'Unknown or expired challenge; request a new one');
  }
}

function fields<K extends string>(body: unknown, keys: readonly K[]): Record<K, string> {
  const o = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  for (const k of keys) if (typeof o[k] !== 'string' || !o[k]) throw invalid(`${k} is required`);
  const out = o as Record<K, string>;
  if ('challenge' in out && !CHALLENGE_PATTERN.test(out['challenge' as K])) throw invalid('challenge must be the value returned by the challenge endpoint');
  return out;
}

/**
 * The client address as seen by the Container Apps ingress, which appends the peer it accepted to
 * X-Forwarded-For; entries before it are client-supplied and ignored. Without the header (tests,
 * direct connections) the socket peer is used.
 */
export function clientIp(request: FastifyRequest): string {
  const header = request.headers['x-forwarded-for'];
  const value = Array.isArray(header) ? header[header.length - 1] : header;
  const last = value?.split(',').pop()?.trim();
  return last || request.ip;
}
