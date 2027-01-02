/**
 * Minimal DER reader: just enough to find one extension in an X.509 certificate (Node's
 * X509Certificate does not expose arbitrary extensions). Definite lengths only, bounded depth.
 */
export class DerError extends Error {}

export interface Tlv { tag: number; value: Buffer; /** Whole element, header included. */ raw: Buffer }

/** Reads the element at `offset`; `end` is where the next element starts. */
export function readTlv(input: Buffer, offset = 0): Tlv & { end: number } {
  if (offset + 2 > input.length) throw new DerError('Truncated DER');
  const tag = input[offset]!;
  if ((tag & 0x1f) === 0x1f) throw new DerError('Multi-byte DER tags are not supported');
  let length = input[offset + 1]!;
  let header = 2;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    if (bytes === 0 || bytes > 4) throw new DerError('Unsupported DER length');
    if (offset + 2 + bytes > input.length) throw new DerError('Truncated DER');
    length = 0;
    for (let i = 0; i < bytes; i++) length = length * 256 + input[offset + 2 + i]!;
    header += bytes;
  }
  const start = offset + header, end = start + length;
  if (end > input.length) throw new DerError('Truncated DER');
  return { tag, value: input.subarray(start, end), raw: input.subarray(offset, end), end };
}

/** The elements inside a constructed value (SEQUENCE, SET, context tag). */
export function children(value: Buffer): Tlv[] {
  const out: Tlv[] = [];
  for (let offset = 0; offset < value.length;) {
    const t = readTlv(value, offset);
    out.push(t);
    offset = t.end;
    if (out.length > 200) throw new DerError('Too many DER elements');
  }
  return out;
}

const SEQUENCE = 0x30, OID = 0x06, BOOLEAN = 0x01, OCTET_STRING = 0x04, EXTENSIONS = 0xa3;

/** Dotted form of an OBJECT IDENTIFIER value. */
export function oidString(value: Buffer): string {
  if (!value.length) throw new DerError('Empty OID');
  const parts: number[] = [];
  let n = 0;
  for (const byte of value) {
    n = n * 128 + (byte & 0x7f);
    if (n > Number.MAX_SAFE_INTEGER) throw new DerError('OID component too large');
    if (!(byte & 0x80)) { parts.push(n); n = 0; }
  }
  const first = parts.shift()!;
  return [first < 80 ? Math.floor(first / 40) : 2, first < 80 ? first % 40 : first - 80, ...parts].join('.');
}

/** extnValue (the OCTET STRING contents) of the certificate extension `oid`, or undefined. */
export function certificateExtension(certificateDer: Buffer, oid: string): Buffer | undefined {
  const cert = readTlv(certificateDer);
  if (cert.tag !== SEQUENCE || cert.end !== certificateDer.length) throw new DerError('Not a certificate');
  const tbs = children(cert.value)[0];
  if (!tbs || tbs.tag !== SEQUENCE) throw new DerError('Not a certificate');
  const extensions = children(tbs.value).find(t => t.tag === EXTENSIONS);
  if (!extensions) return undefined;
  const list = readTlv(extensions.value);
  if (list.tag !== SEQUENCE) throw new DerError('Malformed extensions');
  for (const ext of children(list.value)) {
    if (ext.tag !== SEQUENCE) throw new DerError('Malformed extension');
    const [id, second, third] = children(ext.value);
    if (!id || id.tag !== OID) throw new DerError('Malformed extension');
    if (oidString(id.value) !== oid) continue;
    const value = second?.tag === BOOLEAN ? third : second;
    if (!value || value.tag !== OCTET_STRING) throw new DerError('Malformed extension value');
    return value.value;
  }
  return undefined;
}
