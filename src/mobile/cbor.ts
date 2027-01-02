/**
 * Minimal CBOR decoder (RFC 8949) for Apple App Attest objects: unsigned and negative integers,
 * byte and text strings, arrays, maps, false/true/null. Indefinite lengths, tags, floats and
 * other simple values are refused. Depth, item count and lengths are bounded, and the whole input
 * must be consumed, so malformed or hostile input fails fast instead of allocating.
 */
export type CborValue = number | Buffer | string | boolean | null | CborValue[] | Map<CborValue, CborValue>;

export class CborError extends Error {}

const MAX_DEPTH = 8;
const MAX_ITEMS = 1000;

export function decodeCbor(input: Buffer): CborValue {
  let offset = 0;
  let items = 0;
  const need = (n: number) => { if (n > input.length - offset) throw new CborError('Truncated CBOR'); };
  const argument = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) { need(1); return input[offset++]!; }
    if (info === 25) { need(2); const v = input.readUInt16BE(offset); offset += 2; return v; }
    if (info === 26) { need(4); const v = input.readUInt32BE(offset); offset += 4; return v; }
    if (info === 27) {
      need(8);
      const v = input.readBigUInt64BE(offset); offset += 8;
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new CborError('CBOR integer too large');
      return Number(v);
    }
    throw new CborError('Unsupported CBOR length');
  };
  const item = (depth: number): CborValue => {
    if (depth > MAX_DEPTH) throw new CborError('CBOR nested too deeply');
    if (++items > MAX_ITEMS) throw new CborError('CBOR has too many items');
    need(1);
    const initial = input[offset++]!;
    const major = initial >> 5, info = initial & 0x1f;
    switch (major) {
      case 0: return argument(info);
      case 1: return -1 - argument(info);
      case 2: case 3: {
        const length = argument(info);
        need(length);
        const bytes = input.subarray(offset, offset + length);
        offset += length;
        if (major === 2) return Buffer.from(bytes);
        const text = bytes.toString('utf8');
        if (!Buffer.from(text, 'utf8').equals(bytes)) throw new CborError('Invalid UTF-8 in CBOR text');
        return text;
      }
      case 4: {
        const length = argument(info);
        if (length > MAX_ITEMS) throw new CborError('CBOR array too long');
        const out: CborValue[] = [];
        for (let i = 0; i < length; i++) out.push(item(depth + 1));
        return out;
      }
      case 5: {
        const length = argument(info);
        if (length > MAX_ITEMS) throw new CborError('CBOR map too long');
        const out = new Map<CborValue, CborValue>();
        for (let i = 0; i < length; i++) {
          const key = item(depth + 1);
          if (typeof key !== 'string' && typeof key !== 'number') throw new CborError('Unsupported CBOR map key');
          if (out.has(key)) throw new CborError('Duplicate CBOR map key');
          out.set(key, item(depth + 1));
        }
        return out;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        throw new CborError('Unsupported CBOR simple value');
      default: throw new CborError('Unsupported CBOR type');
    }
  };
  const value = item(0);
  if (offset !== input.length) throw new CborError('Trailing bytes after CBOR');
  return value;
}

/** Map entry by text key, checked to be of the expected kind. */
export function cborField(map: CborValue, key: string | number, kind: 'bytes'): Buffer;
export function cborField(map: CborValue, key: string | number, kind: 'text'): string;
export function cborField(map: CborValue, key: string | number, kind: 'array'): CborValue[];
export function cborField(map: CborValue, key: string | number, kind: 'map'): Map<CborValue, CborValue>;
export function cborField(map: CborValue, key: string | number, kind: 'bytes' | 'text' | 'array' | 'map'): unknown {
  if (!(map instanceof Map)) throw new CborError('Expected a CBOR map');
  const v = map.get(key);
  const ok = kind === 'bytes' ? Buffer.isBuffer(v) : kind === 'text' ? typeof v === 'string' : kind === 'array' ? Array.isArray(v) : v instanceof Map;
  if (!ok) throw new CborError(`CBOR field ${String(key)} is missing or has the wrong type`);
  return v;
}
