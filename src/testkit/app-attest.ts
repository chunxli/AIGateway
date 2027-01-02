import { X509Certificate, createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

/**
 * Test-only builder of Apple-shaped App Attest objects: a CA chain made with a minimal DER
 * encoder (Node cannot create certificates), attestation objects and assertions in CBOR.
 */
const tlv = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
};
const seq = (...p: Buffer[]) => tlv(0x30, ...p);
const oid = (dotted: string) => {
  const [a, b, ...rest] = dotted.split('.').map(Number) as [number, number, ...number[]];
  const bytes = [a * 40 + b];
  for (const n of rest) {
    const chunk = [n & 0x7f];
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
};
const int = (n: number) => tlv(0x02, Buffer.from(n < 128 ? [n] : [0, n & 0xff]));
const name = (cn: string) => seq(tlv(0x31, seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn)))));
const time = (d: Date) => tlv(0x18, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z'));
const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));

interface Issued { cert: X509Certificate; der: Buffer; key: KeyObject }
export function certificate(options: { subject: string; issuer?: Issued; ca?: boolean; extensions?: Buffer[]; notBefore?: Date; notAfter?: Date; serial?: number; key?: { publicKey: KeyObject; privateKey: KeyObject } }): Issued {
  const pair = options.key ?? generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const extensions = [...(options.extensions ?? [])];
  if (options.ca) extensions.push(seq(oid('2.5.29.19'), tlv(0x01, Buffer.from([0xff])), tlv(0x04, seq(tlv(0x01, Buffer.from([0xff]))))));
  const tbs = seq(
    tlv(0xa0, int(2)), int(options.serial ?? 1), ECDSA_SHA256,
    name(options.issuer ? options.issuer.cert.subject.replace(/^CN=/, '') : options.subject),
    seq(time(options.notBefore ?? new Date(Date.now() - 86_400_000)), time(options.notAfter ?? new Date(Date.now() + 365 * 86_400_000))),
    name(options.subject),
    pair.publicKey.export({ type: 'spki', format: 'der' }),
    ...(extensions.length ? [tlv(0xa3, seq(...extensions))] : []),
  );
  const signature = sign('sha256', tbs, options.issuer?.key ?? pair.privateKey);
  const der = seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.from([0]), signature));
  return { cert: new X509Certificate(der), der, key: pair.privateKey };
}

/** CBOR encoder for maps with text keys, byte and text strings, arrays and small integers. */
export function cbor(value: unknown): Buffer {
  const head = (major: number, n: number) => n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n])
    : n < 65536 ? Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]) : Buffer.concat([Buffer.from([(major << 5) | 26]), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; })()]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') { const b = Buffer.from(value); return Buffer.concat([head(3, b.length), b]); }
  if (typeof value === 'number') return head(0, value);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  const entries = Object.entries(value as Record<string, unknown>);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}

const sha256 = (...parts: Buffer[]) => { const h = createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };

export interface Device { keyId: Buffer; keyIdText: string; privateKey: KeyObject; counter: number }

/** A fake Apple CA chain and devices that attest and assert like App Attest does. */
export function attestKit(appIdentifier: string) {
  const root = certificate({ subject: 'Test App Attestation Root CA', ca: true });
  const intermediate = certificate({ subject: 'Test App Attestation CA 1', issuer: root, ca: true, serial: 2 });
  const rpId = sha256(Buffer.from(appIdentifier));

  function attest(challenge: string, over: { environment?: 'production' | 'development'; counter?: number; rpId?: Buffer; nonce?: Buffer; credentialId?: Buffer; issuer?: Issued; keyId?: Buffer; fmt?: string } = {}): { device: Device; attestation: Buffer } {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = pair.publicKey.export({ format: 'jwk' });
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
    const keyId = sha256(point);
    const aaguid = over.environment === 'development' ? Buffer.from('appattestdevelop') : Buffer.concat([Buffer.from('appattest'), Buffer.alloc(7)]);
    const credentialId = over.credentialId ?? keyId;
    const counter = Buffer.alloc(4); counter.writeUInt32BE(over.counter ?? 0);
    const credLen = Buffer.alloc(2); credLen.writeUInt16BE(credentialId.length);
    const authData = Buffer.concat([over.rpId ?? rpId, Buffer.from([0x40]), counter, aaguid, credLen, credentialId, cbor({ '1': 2 })]);
    const nonce = over.nonce ?? sha256(authData, sha256(Buffer.from(challenge)));
    const nonceExt = seq(oid('1.2.840.113635.100.8.2'), tlv(0x04, seq(tlv(0xa1, tlv(0x04, nonce)))));
    const leaf = certificate({ subject: 'credential', issuer: over.issuer ?? intermediate, extensions: [nonceExt], key: pair, serial: 3 });
    const attestation = cbor({ fmt: over.fmt ?? 'apple-appattest', attStmt: { x5c: [leaf.der, intermediate.der], receipt: Buffer.from('receipt') }, authData });
    const id = over.keyId ?? keyId;
    return { device: { keyId: id, keyIdText: id.toString('base64'), privateKey: pair.privateKey, counter: 0 }, attestation };
  }

  function assert(device: Device, clientData: Buffer, over: { counter?: number; rpId?: Buffer } = {}): Buffer {
    device.counter = over.counter ?? device.counter + 1;
    const counter = Buffer.alloc(4); counter.writeUInt32BE(device.counter);
    const authenticatorData = Buffer.concat([over.rpId ?? rpId, Buffer.from([0]), counter]);
    // As the Secure Enclave does: ECDSA-SHA256 over nonce = SHA256(authenticatorData ‖ SHA256(clientData)).
    const nonce = sha256(authenticatorData, sha256(clientData));
    const signature = sign('sha256', nonce, device.privateKey);
    return cbor({ signature, authenticatorData });
  }

  return { root, intermediate, attest, assert, certificate };
}

/** Test-only ECDSA P-256 over a precomputed SHA-256 digest (Key Vault's sign operation), R‖S. */
export function signDigestP256(d: string, digest: Buffer): Buffer {
  const p = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
  const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
  const G: [bigint, bigint] = [0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n, 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n];
  const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;
  const inv = (a: bigint, m: bigint) => { let [r0, r1, s0, s1] = [mod(a, m), m, 1n, 0n]; while (r1) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [s0, s1] = [s1, s0 - q * s1]; } return mod(s0, m); };
  type P = [bigint, bigint] | null;
  const add = (A: P, B: P): P => {
    if (!A) return B; if (!B) return A;
    if (A[0] === B[0] && mod(A[1] + B[1], p) === 0n) return null;
    const l = A[0] === B[0] ? mod(3n * A[0] * A[0] - 3n, p) * inv(2n * A[1], p) : mod(B[1] - A[1], p) * inv(B[0] - A[0], p);
    const x = mod(l * l - A[0] - B[0], p);
    return [x, mod(l * (A[0] - x) - A[1], p)];
  };
  const mul = (k: bigint, P0: P) => { let R: P = null, Q = P0; for (; k > 0n; k >>= 1n) { if (k & 1n) R = add(R, Q); Q = add(Q, Q); } return R; };
  const big = (b: Buffer) => BigInt(`0x${b.toString('hex') || '0'}`);
  const priv = big(Buffer.from(d, 'base64url')), z = big(digest);
  for (;;) {
    const k = mod(big(randomBytes(32)), n - 1n) + 1n;
    const r = mod(mul(k, G)![0], n);
    const s = mod(inv(k, n) * (z + r * priv), n);
    if (r && s) return Buffer.concat([Buffer.from(r.toString(16).padStart(64, '0'), 'hex'), Buffer.from(s.toString(16).padStart(64, '0'), 'hex')]);
  }
}

/** A fake Key Vault key with the given versions (created seconds ago), answering versions, get and sign. */
export function fakeKeyVault(keyUrl: string, versions: { id: string; ageSeconds: number }[], now = () => Date.now()) {
  const keys = new Map(versions.map(v => [v.id, { ...v, pair: generateKeyPairSync('ec', { namedCurve: 'P-256' }) }]));
  const signed: string[] = [];
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.origin + url.pathname;
    const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
    if (path === `${keyUrl}/versions`) return json({ value: [...keys.values()].map(v => ({ kid: `${keyUrl}/${v.id}`, attributes: { enabled: true, created: Math.floor(now() / 1000) - v.ageSeconds } })) });
    for (const v of keys.values()) {
      const jwk = v.pair.publicKey.export({ format: 'jwk' });
      if (path === `${keyUrl}/${v.id}`) return json({ key: { kid: `${keyUrl}/${v.id}`, kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } });
      if (path === `${keyUrl}/${v.id}/sign` && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { value: string };
        signed.push(v.id);
        const d = v.pair.privateKey.export({ format: 'jwk' }).d!;
        return json({ kid: `${keyUrl}/${v.id}`, value: signDigestP256(d, Buffer.from(body.value, 'base64url')).toString('base64url') });
      }
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetcher, signed, keys };
}
