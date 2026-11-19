/** Byte encodings of §1 of `docs/session-wire-spec.md`. */

export class SpecError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'SpecError';
  }
}

export function refuse(code: string): never {
  throw new SpecError(code);
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function u8(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) refuse('u8 out of range');
  return Uint8Array.of(value);
}

export function u32be(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) refuse('u32 out of range');
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function u64(value: number | bigint, littleEndian: boolean): Uint8Array {
  const big = BigInt(value);
  if (big < 0n || big > 0xffff_ffff_ffff_ffffn) refuse('u64 out of range');
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, big, littleEndian);
  return out;
}

export function u64be(value: number | bigint): Uint8Array {
  return u64(value, false);
}

/** Used only by the P-256 prehash and the Noise nonce (§1). */
export function u64le(value: number | bigint): Uint8Array {
  return u64(value, true);
}

export function readU32be(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, false);
}

export function readU64be(bytes: Uint8Array, offset: number): bigint {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(offset, false);
}

const ENCODER = new TextEncoder();
const STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });

/** `utf8(s)` and `"text"`: the bytes of a string, no terminator. */
export function utf8(text: string): Uint8Array {
  return ENCODER.encode(text);
}

export function decodeUtf8(bytes: Uint8Array): string {
  return STRICT_DECODER.decode(bytes);
}

/** ASCII bytes; refuses anything outside 0x00..0x7f. */
export function ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code > 0x7f) refuse('non-ascii');
    out[index] = code;
  }
  return out;
}

export function hex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

export function fromHex(text: string): Uint8Array {
  if (text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) refuse('bad hex');
  const out = new Uint8Array(text.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

/** Constant-time equality over equal lengths; unequal lengths are unequal. */
export function ctEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return ctEqual(left, right);
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const REVERSE = new Int16Array(128).fill(-1);
for (let index = 0; index < ALPHABET.length; index += 1)
  REVERSE[ALPHABET.charCodeAt(index)] = index;

/** Canonical unpadded base64url (§1.5). */
export function b64(bytes: Uint8Array): string {
  let out = '';
  let index = 0;
  for (; index + 3 <= bytes.length; index += 3) {
    const n =
      ((bytes[index] ?? 0) << 16) | ((bytes[index + 1] ?? 0) << 8) | (bytes[index + 2] ?? 0);
    out += ALPHABET.charAt((n >> 18) & 63);
    out += ALPHABET.charAt((n >> 12) & 63);
    out += ALPHABET.charAt((n >> 6) & 63);
    out += ALPHABET.charAt(n & 63);
  }
  const rest = bytes.length - index;
  if (rest === 1) {
    const n = (bytes[index] ?? 0) << 16;
    out += ALPHABET.charAt((n >> 18) & 63) + ALPHABET.charAt((n >> 12) & 63);
  } else if (rest === 2) {
    const n = ((bytes[index] ?? 0) << 16) | ((bytes[index + 1] ?? 0) << 8);
    out +=
      ALPHABET.charAt((n >> 18) & 63) +
      ALPHABET.charAt((n >> 12) & 63) +
      ALPHABET.charAt((n >> 6) & 63);
  }
  return out;
}

/** The canonical string length for `n` bytes: `4⌊n/3⌋ + {0,2,3}[n mod 3]`. */
export function b64Length(n: number): number {
  return 4 * Math.floor(n / 3) + ([0, 2, 3][n % 3] ?? 0);
}

/**
 * Strict decoder of §1.5. The decoded size must be `min` exactly, or lie in `[min, max]` for a
 * field with a range (a Noise message).
 */
export function unb64(text: string, min: number, max: number = min): Uint8Array {
  if (text.length === 0) refuse('b64 empty');
  const remainder = text.length % 4;
  if (remainder === 1) refuse('b64 length');
  const decodedLength = Math.floor(text.length / 4) * 3 + (remainder === 0 ? 0 : remainder - 1);
  if (decodedLength < min || decodedLength > max) refuse('b64 size');
  const out = new Uint8Array(decodedLength);
  let buffer = 0;
  let bits = 0;
  let written = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const value = code < 128 ? (REVERSE[code] ?? -1) : -1;
    if (value < 0) refuse('b64 alphabet');
    buffer = ((buffer << 6) | value) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[written] = (buffer >> bits) & 0xff;
      written += 1;
    }
  }
  if ((buffer & ((1 << bits) - 1)) !== 0) refuse('b64 non-canonical');
  return out;
}
