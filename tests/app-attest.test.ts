import { describe, expect, it } from 'vitest';
import { X509Certificate, createHash, sign } from 'node:crypto';
import { CborError, decodeCbor } from '../src/mobile/cbor.ts';
import { DerError, readTlv } from '../src/mobile/der.ts';
import { APPLE_APP_ATTEST_ROOT_PEM, APPLE_APP_ATTEST_ROOT_SHA256, AttestError, challengeForms, decodeBase64, verifyAssertion, verifyAttestation } from '../src/mobile/app-attest.ts';
import { attestKit, cbor } from '../src/testkit/app-attest.ts';

const APP = 'ABCDE12345.com.example.app';
const CHALLENGE = Buffer.alloc(32, 7).toString('base64url');

describe('CBOR decoder', () => {
  it('decodes maps, strings, arrays and integers', () => {
    const v = decodeCbor(cbor({ a: [1, 300, 70000], b: Buffer.from([1, 2]), c: 'x' })) as Map<string, unknown>;
    expect(v.get('a')).toEqual([1, 300, 70000]);
    expect(v.get('b')).toEqual(Buffer.from([1, 2]));
    expect(v.get('c')).toBe('x');
  });
  it('refuses truncated, trailing, deep, indefinite and oversized input', () => {
    expect(() => decodeCbor(Buffer.from([0x42, 1]))).toThrow(CborError);
    expect(() => decodeCbor(Buffer.from([1, 2]))).toThrow(CborError);
    expect(() => decodeCbor(Buffer.from([...Array(20).fill(0x81), 0]))).toThrow(/deeply/);
    expect(() => decodeCbor(Buffer.from([0x5f]))).toThrow(CborError);
    expect(() => decodeCbor(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff]))).toThrow(/Truncated/);
    expect(() => decodeCbor(Buffer.from([0x9a, 0x00, 0x10, 0x00, 0x00]))).toThrow(/too long/);
    expect(() => decodeCbor(Buffer.from([0xa2, 0x61, 0x61, 0, 0x61, 0x61, 0]))).toThrow(/Duplicate/);
    expect(() => decodeCbor(Buffer.from([0xc0, 0]))).toThrow(CborError);
  });
});

describe('DER reader', () => {
  it('refuses truncated and oversized lengths', () => {
    expect(() => readTlv(Buffer.from([0x30, 0x05, 0]))).toThrow(DerError);
    expect(() => readTlv(Buffer.from([0x30, 0x85, 1, 1, 1, 1, 1]))).toThrow(DerError);
    expect(() => readTlv(Buffer.from([0x30]))).toThrow(DerError);
  });
});

describe('App Attest verification', () => {
  const kit = attestKit(APP);
  const run = (attestation: Buffer, keyId: Buffer, over: { challenge?: string; apps?: string[] } = {}) =>
    verifyAttestation({ keyId, attestation, challenge: over.challenge ?? CHALLENGE, appIdentifiers: over.apps ?? [APP], root: kit.root.cert });

  it('pins the Apple root by fingerprint', () => {
    expect(new X509Certificate(APPLE_APP_ATTEST_ROOT_PEM).fingerprint256).toBe(APPLE_APP_ATTEST_ROOT_SHA256);
  });

  it('accepts a valid attestation and reads the environment', () => {
    const { device, attestation } = kit.attest(CHALLENGE);
    const result = run(attestation, device.keyId);
    expect(result).toMatchObject({ appIdentifier: APP, environment: 'production' });
    expect(result.publicKey).toContain('BEGIN PUBLIC KEY');
    const dev = kit.attest(CHALLENGE, { environment: 'development' });
    expect(run(dev.attestation, dev.device.keyId).environment).toBe('development');
  });

  it('refuses each broken rule', () => {
    const cases: [string, Parameters<typeof kit.attest>[1], RegExp][] = [
      ['nonce', { nonce: Buffer.alloc(32) }, /nonce/],
      ['rp id', { rpId: Buffer.alloc(32) }, /another app/],
      ['counter', { counter: 1 }, /counter/],
      ['credential id', { credentialId: Buffer.alloc(32, 1) }, /Credential ID|nonce/],
      ['format', { fmt: 'packed' }, /Not an App Attest/],
    ];
    for (const [, over, message] of cases) {
      const { device, attestation } = kit.attest(CHALLENGE, over);
      expect(() => run(attestation, device.keyId)).toThrow(message);
    }
    const ok = kit.attest(CHALLENGE);
    expect(() => run(ok.attestation, Buffer.alloc(32))).toThrow(/Key ID/);
    expect(() => run(ok.attestation, ok.device.keyId, { challenge: Buffer.alloc(32, 8).toString('base64url') })).toThrow(/nonce/);
    expect(() => verifyAttestation({ keyId: ok.device.keyId, attestation: ok.attestation, challenge: CHALLENGE, appIdentifiers: [APP] })).toThrow(/Apple/);
    const stranger = kit.certificate({ subject: 'Test App Attestation CA 1', ca: true });
    const forged = kit.attest(CHALLENGE, { issuer: stranger });
    expect(() => run(forged.attestation, forged.device.keyId)).toThrow(/Apple/);
    expect(() => run(Buffer.from([0xa1, 0x63]), ok.device.keyId)).toThrow(AttestError);
  });

  it('accepts the challenge hashed as text or as its 32 bytes', () => {
    expect(challengeForms(CHALLENGE)).toHaveLength(2);
    const { device, attestation } = kit.attest(CHALLENGE);
    const { publicKey } = run(attestation, device.keyId);
    const raw = kit.assert(device, Buffer.from(CHALLENGE, 'base64url'));
    expect(verifyAssertion({ assertion: raw, clientData: challengeForms(CHALLENGE), publicKey, appIdentifier: APP, previousCounter: 0 })).toBe(1);
  });

  it('verifies assertions with an increasing counter', () => {
    const { device, attestation } = kit.attest(CHALLENGE);
    const { publicKey } = run(attestation, device.keyId);
    const data = challengeForms(CHALLENGE);
    const a1 = kit.assert(device, Buffer.from(CHALLENGE));
    expect(verifyAssertion({ assertion: a1, clientData: data, publicKey, appIdentifier: APP, previousCounter: 0 })).toBe(1);
    expect(() => verifyAssertion({ assertion: a1, clientData: data, publicKey, appIdentifier: APP, previousCounter: 1 })).toThrow(/counter/);
    expect(() => verifyAssertion({ assertion: kit.assert(device, Buffer.from('other')), clientData: data, publicKey, appIdentifier: APP, previousCounter: 1 })).toThrow(/signature/);
    expect(() => verifyAssertion({ assertion: kit.assert(device, Buffer.from(CHALLENGE), { rpId: Buffer.alloc(32) }), clientData: data, publicKey, appIdentifier: APP, previousCounter: 1 })).toThrow(/another app/);
    const other = kit.attest(CHALLENGE);
    expect(() => verifyAssertion({ assertion: kit.assert(other.device, Buffer.from(CHALLENGE)), clientData: data, publicKey, appIdentifier: APP, previousCounter: 0 })).toThrow(/signature/);
  });

  it('verifies the signature over the nonce as Apple specifies, and refuses the unhashed form', () => {
    const { device, attestation } = kit.attest(CHALLENGE);
    const { publicKey } = run(attestation, device.keyId);
    const counter = Buffer.alloc(4); counter.writeUInt32BE(1);
    const authenticatorData = Buffer.concat([createHash('sha256').update(APP).digest(), Buffer.from([0]), counter]);
    const clientDataHash = createHash('sha256').update(CHALLENGE).digest();
    const nonce = createHash('sha256').update(Buffer.concat([authenticatorData, clientDataHash])).digest();
    // Apple: the assertion signature is valid for nonce (ECDSA with SHA-256 over nonce).
    const apple = cbor({ signature: sign('sha256', nonce, device.privateKey), authenticatorData });
    expect(verifyAssertion({ assertion: apple, clientData: challengeForms(CHALLENGE), publicKey, appIdentifier: APP, previousCounter: 0 })).toBe(1);
    const unhashed = cbor({ signature: sign('sha256', Buffer.concat([authenticatorData, clientDataHash]), device.privateKey), authenticatorData });
    expect(() => verifyAssertion({ assertion: unhashed, clientData: challengeForms(CHALLENGE), publicKey, appIdentifier: APP, previousCounter: 0 })).toThrow(/signature/);
  });

  it('decodes base64 and base64url with a size cap', () => {
    expect(decodeBase64('AQID', 10)).toEqual(Buffer.from([1, 2, 3]));
    expect(decodeBase64('-_8', 10)).toEqual(Buffer.from([0xfb, 0xff]));
    expect(decodeBase64('not base64!', 10)).toBeUndefined();
    expect(decodeBase64('A'.repeat(100), 10)).toBeUndefined();
  });
});
