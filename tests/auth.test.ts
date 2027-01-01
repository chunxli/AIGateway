import { describe, expect, it } from 'vitest';
import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { JwksCache } from '../src/auth/jwks.ts';
import { TrustedIssuers, issuersSchema, parseCaller, type TrustedIssuer } from '../src/auth/issuers.ts';
import type { Jwk } from '../src/auth/jwt.ts';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const NOW = 1_800_000_000;

function keyPair(kind: 'ES256' | 'RS256', kid: string) {
  const { privateKey, publicKey } = kind === 'ES256'
    ? generateKeyPairSync('ec', { namedCurve: 'P-256' })
    : generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kind, kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: kind } as Jwk };
}
function token(key: { kind: 'ES256' | 'RS256'; kid: string; privateKey: KeyObject }, claims: Record<string, unknown>, header: Record<string, unknown> = {}) {
  const h = b64({ alg: key.kind, kid: key.kid, typ: 'JWT', ...header });
  const p = b64(claims);
  const data = Buffer.from(`${h}.${p}`);
  const s = key.kind === 'ES256' ? sign('sha256', data, { key: key.privateKey, dsaEncoding: 'ieee-p1363' }) : sign('RSA-SHA256', data, key.privateKey);
  return `${h}.${p}.${s.toString('base64url')}`;
}
const claims = (over: Record<string, unknown> = {}) => ({ iss: 'https://auth.app.example', aud: 'aigw', sub: 'user-1', iat: NOW - 10, exp: NOW + 600, ...over });

function setup(keys: Jwk[][], extra: Partial<TrustedIssuer> = {}) {
  let fetches = 0;
  let clock = NOW * 1000;
  const fetcher = (async () => { const k = keys[Math.min(fetches, keys.length - 1)]!; fetches++; return new Response(JSON.stringify({ keys: k })); }) as unknown as typeof fetch;
  const jwks = new JwksCache({ fetcher, now: () => clock });
  const issuers = issuersSchema.parse([{ kind: 'app', appId: 'chat-app', issuer: 'https://auth.app.example', jwksUri: 'https://auth.app.example/jwks', audience: 'aigw', ...extra }]);
  const auth = new TrustedIssuers(issuers, { jwks, now: () => clock });
  return { auth, fetches: () => fetches, advance: (ms: number) => { clock += ms; } };
}
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

describe('trusted issuer tokens', () => {
  const es = keyPair('ES256', 'es-1');
  const rs = keyPair('RS256', 'rs-1');

  it('accepts valid ES256 and RS256 tokens and returns "<appId>:<sub>"', async () => {
    const { auth } = setup([[es.jwk, rs.jwk]]);
    expect(await auth.authenticate(bearer(token(es, claims())))).toBe('chat-app:user-1');
    expect(await auth.authenticate(bearer(token(rs, claims({ aud: ['other', 'aigw'], sub: 'u2' }))))).toBe('chat-app:u2');
    expect(parseCaller('chat-app:user:with:colons')).toEqual({ appId: 'chat-app', subject: 'user:with:colons' });
  });

  it('rejects expired, not-yet-valid, wrong audience or issuer, missing subject and over-long tokens', async () => {
    const { auth } = setup([[es.jwk]]);
    const reject = (c: Record<string, unknown>, message: string) => expect(auth.authenticate(bearer(token(es, claims(c))))).rejects.toThrow(message);
    await reject({ exp: NOW - 120 }, 'expired');
    await reject({ nbf: NOW + 300 }, 'not yet valid');
    await reject({ iat: NOW + 300, exp: NOW + 600 }, 'issue time');
    await reject({ aud: 'someone-else' }, 'audience');
    await reject({ iss: 'https://evil.example' }, 'issuer not accepted');
    await reject({ sub: '' }, 'subject');
    await reject({ iat: NOW - 10, exp: NOW + 3600 }, 'lifetime');
    // Within the 60 s clock skew is still accepted.
    expect(await auth.authenticate(bearer(token(es, claims({ exp: NOW - 30 }))))).toBe('chat-app:user-1');
  });

  it('rejects alg none, HMAC, algorithms not allowed for the issuer, tampering and bad headers', async () => {
    const { auth } = setup([[es.jwk, rs.jwk]], { algorithms: ['ES256'] });
    const none = `${b64({ alg: 'none', kid: 'es-1' })}.${b64(claims())}.`;
    await expect(auth.authenticate(bearer(none))).rejects.toThrow();
    const h = b64({ alg: 'HS256', kid: 'es-1' }), p = b64(claims());
    const hmac = `${h}.${p}.${createHmac('sha256', JSON.stringify(es.jwk)).update(`${h}.${p}`).digest('base64url')}`;
    await expect(auth.authenticate(bearer(hmac))).rejects.toThrow('algorithm not allowed');
    await expect(auth.authenticate(bearer(token(rs, claims())))).rejects.toThrow('algorithm not allowed');
    const good = token(es, claims());
    const [gh, , gs] = good.split('.');
    await expect(auth.authenticate(bearer(`${gh}.${b64(claims({ sub: 'admin' }))}.${gs}`))).rejects.toThrow('signature');
    await expect(auth.authenticate({})).rejects.toThrow('bearer token is required');
    await expect(auth.authenticate(bearer('not.a.jwt!'))).rejects.toThrow('Malformed');
  });

  it('refreshes the JWKS once for an unknown kid (rotation), and rate-limits further refreshes', async () => {
    const rotated = keyPair('ES256', 'es-2');
    const { auth, fetches, advance } = setup([[es.jwk], [es.jwk, rotated.jwk]]);
    expect(await auth.authenticate(bearer(token(es, claims())))).toBe('chat-app:user-1');
    expect(fetches()).toBe(1);
    expect(await auth.authenticate(bearer(token(rotated, claims())))).toBe('chat-app:user-1');
    expect(fetches()).toBe(2);
    const unknown = keyPair('ES256', 'es-unknown');
    await expect(auth.authenticate(bearer(token(unknown, claims())))).rejects.toThrow('No matching signing key');
    await expect(auth.authenticate(bearer(token(unknown, claims())))).rejects.toThrow('No matching signing key');
    expect(fetches()).toBe(2);
    advance(61_000);
    await expect(auth.authenticate(bearer(token(unknown, claims())))).rejects.toThrow('No matching signing key');
    expect(fetches()).toBe(3);
  });

  it('refuses http JWKS URLs and private keys published in a JWKS', async () => {
    expect(() => issuersSchema.parse([{ kind: 'app', appId: 'a', issuer: 'https://x', jwksUri: 'http://x/jwks', audience: 'aigw' }])).toThrow();
    const leaked = { ...es.privateKey.export({ format: 'jwk' }), kid: 'es-1', use: 'sig', alg: 'ES256' } as Jwk;
    const { auth } = setup([[leaked]]);
    await expect(auth.authenticate(bearer(token(es, claims())))).rejects.toThrow();
  });

  it('accepts Entra tokens for the tenant, uses the object ID, and enforces required app roles', async () => {
    const tenant = '11111111-2222-3333-4444-555555555555';
    const fetcher = (async () => new Response(JSON.stringify({ keys: [rs.jwk] }))) as unknown as typeof fetch;
    const issuers = issuersSchema.parse([{ kind: 'entra', appId: 'backend', tenantId: tenant, audience: 'api://aigw', requiredRoles: ['Gateway.Invoke'] }]);
    const auth = new TrustedIssuers(issuers, { jwks: new JwksCache({ fetcher }), now: () => NOW * 1000 });
    const entra = (over: Record<string, unknown>) => token(rs, { iss: `https://login.microsoftonline.com/${tenant}/v2.0`, aud: 'api://aigw', sub: 'pairwise', oid: 'mi-object-id', tid: tenant, iat: NOW - 10, exp: NOW + 3000, ...over });
    expect(await auth.authenticate(bearer(entra({ roles: ['Gateway.Invoke'] })))).toBe('backend:mi-object-id');
    // v1 issuer form for the same tenant is accepted too.
    expect(await auth.authenticate(bearer(entra({ iss: `https://sts.windows.net/${tenant}/`, roles: ['Gateway.Invoke'] })))).toBe('backend:mi-object-id');
    await expect(auth.authenticate(bearer(entra({ roles: [] })))).rejects.toThrow('required app role');
    await expect(auth.authenticate(bearer(entra({ roles: ['Gateway.Invoke'], tid: '99999999-2222-3333-4444-555555555555' })))).rejects.toThrow('tenant');
  });

  it('rejects duplicate app IDs and two apps sharing one issuer', () => {
    const app = { kind: 'app', appId: 'a', issuer: 'https://x', jwksUri: 'https://x/jwks', audience: 'aigw' };
    expect(() => issuersSchema.parse([app, app])).toThrow('Duplicate appId');
    expect(() => new TrustedIssuers(issuersSchema.parse([app, { ...app, appId: 'b' }]))).toThrow('share the issuer');
  });
});
