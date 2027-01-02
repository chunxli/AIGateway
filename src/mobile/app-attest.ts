import { X509Certificate, createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { CborError, cborField, decodeCbor } from './cbor.ts';
import { DerError, certificateExtension, children, readTlv } from './der.ts';

/**
 * Apple App Attestation Root CA, pinned. Source:
 * https://www.apple.com/certificateauthority/Apple_App_Attestation_Root_CA.pem
 * SHA-256 fingerprint 1C:B9:82:3B:A2:8B:A6:AD:2D:33:A0:06:94:1D:E2:AE:4F:51:3E:F1:D4:E8:31:B9:F7:E0:FA:7B:62:42:C9:32
 */
export const APPLE_APP_ATTEST_ROOT_PEM = `-----BEGIN CERTIFICATE-----
MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYw
JAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwK
QXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNa
Fw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlv
biBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9y
bmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdh
NbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9au
Yen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9TgS41o0IwQDAPBgNVHRMBAf8EBTADAQH/
MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYw
CgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn
53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4xDgEgllF7En3VcE3iexZZtKeYnpqtijV
oyFraWVIyd/dganmrduC1bmTBGwD
-----END CERTIFICATE-----
`;
export const APPLE_APP_ATTEST_ROOT_SHA256 = '1C:B9:82:3B:A2:8B:A6:AD:2D:33:A0:06:94:1D:E2:AE:4F:51:3E:F1:D4:E8:31:B9:F7:E0:FA:7B:62:42:C9:32';

let pinnedRoot: X509Certificate | undefined;
function appleRoot(): X509Certificate {
  if (!pinnedRoot) {
    const root = new X509Certificate(APPLE_APP_ATTEST_ROOT_PEM);
    if (root.fingerprint256 !== APPLE_APP_ATTEST_ROOT_SHA256) throw new Error('Pinned Apple App Attest root does not match its fingerprint');
    pinnedRoot = root;
  }
  return pinnedRoot;
}

/** A verification failure; the routes answer 401 without details beyond the message. */
export class AttestError extends Error {}

export type AttestEnvironment = 'production' | 'development';
const NONCE_OID = '1.2.840.113635.100.8.2';
const AAGUID_PRODUCTION = Buffer.concat([Buffer.from('appattest'), Buffer.alloc(7)]);
const AAGUID_DEVELOPMENT = Buffer.from('appattestdevelop');

const sha256 = (...parts: Buffer[]) => { const h = createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };
/** SHA-256 of "<Team ID>.<bundle ID>", the relying party ID hash in authenticator data. */
export const rpIdHash = (appIdentifier: string) => sha256(Buffer.from(appIdentifier, 'utf8'));

/**
 * Client data the app may have hashed for a challenge string: its UTF-8 text (documented form),
 * or the 32 bytes it encodes. Both come from the same single-use server challenge.
 */
export function challengeForms(challenge: string): Buffer[] {
  const forms = [Buffer.from(challenge, 'utf8')];
  const raw = Buffer.from(challenge, 'base64url');
  if (raw.length === 32) forms.push(raw);
  return forms;
}

/** Base64 or base64url bytes; undefined when the text is not valid encoding. */
export function decodeBase64(value: string, maxBytes: number): Buffer | undefined {
  if (!value || value.length > Math.ceil(maxBytes / 3) * 4 + 4 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return undefined;
  const bytes = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return bytes.length && bytes.length <= maxBytes ? bytes : undefined;
}

interface AuthData { rpIdHash: Buffer; flags: number; counter: number; aaguid?: Buffer; credentialId?: Buffer }
function parseAuthData(data: Buffer, attested: boolean): AuthData {
  if (data.length < 37) throw new AttestError('Authenticator data is too short');
  const out: AuthData = { rpIdHash: data.subarray(0, 32), flags: data[32]!, counter: data.readUInt32BE(33) };
  if (attested) {
    if (!(out.flags & 0x40) || data.length < 55) throw new AttestError('Authenticator data has no attested credential');
    out.aaguid = data.subarray(37, 53);
    const length = data.readUInt16BE(53);
    if (55 + length > data.length) throw new AttestError('Authenticator data is truncated');
    out.credentialId = data.subarray(55, 55 + length);
  }
  return out;
}

function uncompressedPoint(key: KeyObject): Buffer {
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new AttestError('Credential key is not P-256');
  const jwk = key.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
}

function nonceOf(cert: X509Certificate): Buffer {
  const ext = certificateExtension(cert.raw, NONCE_OID);
  if (!ext) throw new AttestError('Credential certificate has no nonce');
  // SEQUENCE { [1] EXPLICIT OCTET STRING nonce }
  const seq = readTlv(ext);
  const tagged = seq.tag === 0x30 ? children(seq.value).find(t => t.tag === 0xa1) : undefined;
  const octets = tagged ? readTlv(tagged.value) : undefined;
  if (!octets || octets.tag !== 0x04) throw new AttestError('Credential certificate nonce is malformed');
  return octets.value;
}

function checkChain(x5c: unknown[], root: X509Certificate, now: Date): X509Certificate {
  if (x5c.length !== 2 || !x5c.every(Buffer.isBuffer)) throw new AttestError('Expected the credential and intermediate certificates');
  let leaf: X509Certificate, intermediate: X509Certificate;
  try { leaf = new X509Certificate(x5c[0] as Buffer); intermediate = new X509Certificate(x5c[1] as Buffer); }
  catch { throw new AttestError('Attestation certificates are malformed'); }
  for (const c of [leaf, intermediate, root])
    if (now < c.validFromDate || now > c.validToDate) throw new AttestError('An attestation certificate is not valid now');
  if (!intermediate.ca || !intermediate.checkIssued(root) || !intermediate.verify(root.publicKey)) throw new AttestError('Attestation certificate chain does not lead to Apple');
  if (!leaf.checkIssued(intermediate) || !leaf.verify(intermediate.publicKey)) throw new AttestError('Attestation certificate chain does not lead to Apple');
  return leaf;
}

export interface Attested {
  appIdentifier: string;
  environment: AttestEnvironment;
  /** SPKI PEM of the device key, for later assertions. */
  publicKey: string;
  receipt: Buffer;
}

/**
 * Validates an App Attest attestation object, following Apple's "Validating apps that connect to
 * your server": certificate chain to the pinned root, nonce, key ID, relying party, counter,
 * environment and credential ID. `appIdentifiers` are the accepted "<Team ID>.<bundle ID>" values.
 */
export function verifyAttestation(input: {
  keyId: Buffer; attestation: Buffer; challenge: string; appIdentifiers: readonly string[];
  /** Tests only: a root other than Apple's. */ root?: X509Certificate; now?: Date;
}): Attested {
  try {
    const obj = decodeCbor(input.attestation);
    if (cborField(obj, 'fmt', 'text') !== 'apple-appattest') throw new AttestError('Not an App Attest attestation');
    const statement = cborField(obj, 'attStmt', 'map');
    const authData = cborField(obj, 'authData', 'bytes');
    const leaf = checkChain(cborField(statement, 'x5c', 'array'), input.root ?? appleRoot(), input.now ?? new Date());
    const receipt = cborField(statement, 'receipt', 'bytes');
    const nonce = nonceOf(leaf);
    if (!challengeForms(input.challenge).some(form => sha256(authData, sha256(form)).equals(nonce))) throw new AttestError('Attestation nonce does not match the challenge');
    if (input.keyId.length !== 32 || !sha256(uncompressedPoint(leaf.publicKey)).equals(input.keyId)) throw new AttestError('Key ID does not match the credential key');
    const auth = parseAuthData(authData, true);
    const appIdentifier = input.appIdentifiers.find(id => rpIdHash(id).equals(auth.rpIdHash));
    if (!appIdentifier) throw new AttestError('Attestation is for another app');
    if (auth.counter !== 0) throw new AttestError('Attestation counter is not zero');
    const environment: AttestEnvironment | undefined = auth.aaguid!.equals(AAGUID_PRODUCTION) ? 'production' : auth.aaguid!.equals(AAGUID_DEVELOPMENT) ? 'development' : undefined;
    if (!environment) throw new AttestError('Unknown App Attest environment');
    if (!auth.credentialId!.equals(input.keyId)) throw new AttestError('Credential ID does not match the key ID');
    return { appIdentifier, environment, publicKey: leaf.publicKey.export({ type: 'spki', format: 'pem' }).toString(), receipt };
  } catch (e) {
    if (e instanceof CborError || e instanceof DerError) throw new AttestError('Attestation is malformed');
    throw e;
  }
}

/**
 * Validates an App Attest assertion over `clientData`: ECDSA-SHA256 signature by the registered
 * key over nonce = SHA256(authenticatorData ‖ SHA256(clientData)), relying party, and a counter
 * above the stored one.
 * Returns the new counter, which the caller must store atomically (only if still higher).
 */
export function verifyAssertion(input: { assertion: Buffer; clientData: readonly Buffer[]; publicKey: string; appIdentifier: string; previousCounter: number }): number {
  try {
    const obj = decodeCbor(input.assertion);
    const signature = cborField(obj, 'signature', 'bytes');
    const authData = cborField(obj, 'authenticatorData', 'bytes');
    const auth = parseAuthData(authData, false);
    const key = createPublicKey(input.publicKey);
    // nonce = SHA256(authenticatorData ‖ SHA256(clientData)); the device signs nonce with
    // ECDSA-SHA256, which hashes it once more, so nonce itself is the message to verify.
    const signed = input.clientData.some(data => {
      try { return verify('sha256', sha256(authData, sha256(data)), { key, dsaEncoding: 'der' }, signature); }
      catch { return false; }
    });
    if (!signed) throw new AttestError('Assertion signature is invalid');
    if (!rpIdHash(input.appIdentifier).equals(auth.rpIdHash)) throw new AttestError('Assertion is for another app');
    if (auth.counter <= input.previousCounter) throw new AttestError('Assertion counter did not increase');
    return auth.counter;
  } catch (e) {
    if (e instanceof CborError || e instanceof DerError) throw new AttestError('Assertion is malformed');
    throw e;
  }
}
