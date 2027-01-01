import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import { GatewayError } from '../providers.ts';

export type JwtAlgorithm = 'ES256' | 'RS256';
export interface Jwk extends JsonWebKey { kid?: string; use?: string; alg?: string }
export interface JwtClaims { iss: string; sub: string; aud: string | string[]; exp: number; iat: number; nbf?: number; [claim: string]: unknown }
export interface JwtHeader { alg: string; kid?: string; typ?: string }

export interface VerifyOptions {
  issuer: string;
  audience: string;
  algorithms: readonly JwtAlgorithm[];
  /** Longest accepted lifetime (exp − iat), so a leaked token is useful only briefly. */
  maxLifetimeSeconds: number;
  clockSkewSeconds?: number;
  now?: number;
}

const deny = (message: string) => new GatewayError(401, 'invalid_token', message);

function decodePart<T>(part: string | undefined): T {
  if (!part || !/^[A-Za-z0-9_-]+$/.test(part)) throw deny('Malformed token');
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as T; }
  catch { throw deny('Malformed token'); }
}

/** Header and claims without any verification: only for choosing the issuer and key. */
export function peek(token: string): { header: JwtHeader; claims: Partial<JwtClaims> } {
  const parts = token.split('.');
  if (parts.length !== 3) throw deny('Malformed token');
  const header = decodePart<JwtHeader>(parts[0]);
  const claims = decodePart<Partial<JwtClaims>>(parts[1]);
  if (!header || typeof header !== 'object' || typeof header.alg !== 'string') throw deny('Malformed token');
  if (!claims || typeof claims !== 'object') throw deny('Malformed token');
  return { header, claims };
}

const keyCache = new WeakMap<Jwk, KeyObject>();
function publicKey(jwk: Jwk): KeyObject {
  let key = keyCache.get(jwk);
  if (!key) {
    // Only public material is imported; a JWK with a private part is refused.
    if ('d' in jwk && jwk.d !== undefined) throw deny('Signing key is not a public key');
    key = createPublicKey({ key: jwk, format: 'jwk' });
    keyCache.set(jwk, key);
  }
  return key;
}

function keyMatches(jwk: Jwk, alg: JwtAlgorithm): boolean {
  if (jwk.use !== undefined && jwk.use !== 'sig') return false;
  if (jwk.alg !== undefined && jwk.alg !== alg) return false;
  return alg === 'ES256' ? jwk.kty === 'EC' && jwk.crv === 'P-256' : jwk.kty === 'RSA';
}

/**
 * Verifies a compact JWS against one issuer's keys: algorithm allow-list (never `none` or HMAC),
 * key chosen by `kid`, signature, then issuer, audience, time window, lifetime cap and subject.
 * `keys` returns the issuer's current JWKS; `refresh` is called once when no key has the token's
 * `kid`, to pick up a key rotation.
 */
export async function verifyJwt(token: string, keys: () => Promise<Jwk[]>, options: VerifyOptions, refresh?: () => Promise<Jwk[]>): Promise<JwtClaims> {
  const { header, claims } = peek(token);
  const alg = header.alg as JwtAlgorithm;
  if (!options.algorithms.includes(alg)) throw deny('Token algorithm not allowed');
  let candidates = (await keys()).filter(k => keyMatches(k, alg) && (header.kid === undefined || k.kid === header.kid));
  if (!candidates.length && refresh) candidates = (await refresh()).filter(k => keyMatches(k, alg) && (header.kid === undefined || k.kid === header.kid));
  if (!candidates.length) throw deny('No matching signing key');
  const [h, p, s] = token.split('.') as [string, string, string];
  const data = Buffer.from(`${h}.${p}`);
  const signature = Buffer.from(s, 'base64url');
  const valid = candidates.some(jwk => {
    try {
      return alg === 'ES256'
        ? verify('sha256', data, { key: publicKey(jwk), dsaEncoding: 'ieee-p1363' }, signature)
        : verify('RSA-SHA256', data, publicKey(jwk), signature);
    } catch { return false; }
  });
  if (!valid) throw deny('Invalid token signature');

  const now = options.now ?? Math.floor(Date.now() / 1000);
  const skew = options.clockSkewSeconds ?? 60;
  if (claims.iss !== options.issuer) throw deny('Token issuer not accepted');
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(options.audience)) throw deny('Token audience not accepted');
  if (typeof claims.exp !== 'number' || claims.exp + skew <= now) throw deny('Token expired');
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf - skew > now)) throw deny('Token not yet valid');
  if (typeof claims.iat !== 'number' || claims.iat - skew > now) throw deny('Token issue time invalid');
  if (claims.exp - claims.iat > options.maxLifetimeSeconds) throw deny('Token lifetime exceeds the allowed maximum');
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 256) throw deny('Token subject missing');
  return claims as JwtClaims;
}
