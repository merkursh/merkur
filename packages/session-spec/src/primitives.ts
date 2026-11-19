/** §2 primitives over `@noble/*`, and the shared constructions of §1.1–§1.4. */

import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { expand, extract } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { ascii, concat, ctEqual, refuse, u8, u64be, u64le } from './bytes';

export const SHA512 = (data: Uint8Array): Uint8Array => sha512(data);
export const SHA256 = (data: Uint8Array): Uint8Array => sha256(data);
export const HMAC = (key: Uint8Array, message: Uint8Array): Uint8Array =>
  hmac(sha512, key, message);
/** HKDF-Extract with SHA-512: `HMAC(salt, ikm)`. */
export const Extract = (salt: Uint8Array, ikm: Uint8Array): Uint8Array =>
  extract(sha512, ikm, salt);
export const Expand = (prk: Uint8Array, info: Uint8Array, length: number): Uint8Array =>
  expand(sha512, prk, info, length);

export const DH_LEN = 32;
export function x25519Public(privateKey: Uint8Array): Uint8Array {
  return x25519.getPublicKey(privateKey);
}
/** noble refuses an all-zero result (a low-order public key); §5 says nothing either way. */
export function x25519Shared(privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== DH_LEN) refuse('x25519 key length');
  try {
    return x25519.getSharedSecret(privateKey, publicKey);
  } catch (error) {
    if (error instanceof Error && error.message === 'invalid private or public key received') {
      refuse('x25519 low-order key');
    }
    throw error;
  }
}

/** `0x00000000 || u64le(n)`. */
export function noiseNonce(n: bigint): Uint8Array {
  return concat(new Uint8Array(4), u64le(n));
}

export function aeadSeal(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  return chacha20poly1305(key, nonce, aad).encrypt(plaintext);
}

/** Returns `undefined` on a tag failure. */
export function aeadOpen(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array | undefined {
  if (ciphertext.length < 16) return undefined;
  try {
    return chacha20poly1305(key, nonce, aad).decrypt(ciphertext);
  } catch (error) {
    // noble's one authentication failure; anything else is a bug and propagates.
    if (error instanceof Error && error.message === 'invalid tag') return undefined;
    throw error;
  }
}

/** `T(domain; f1, …, fn)` of §1.1. */
export function transcript(domain: string, ...fields: readonly Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [ascii(domain), u8(0)];
  fields.forEach((field, index) => {
    parts.push(u8(index + 1), u64be(field.length), field);
  });
  return concat(...parts);
}

/** A receiver identifies a transcript of a kind by `domain || 0x00` (§1.1). */
export function hasTranscriptPrefix(domain: string, bytes: Uint8Array): boolean {
  const prefix = concat(ascii(domain), u8(0));
  return bytes.length >= prefix.length && ctEqual(bytes.subarray(0, prefix.length), prefix);
}

/**
 * Parses a §1.1 transcript back into fields, refusing a wrong prefix, a wrong tag sequence,
 * a truncated or trailing field, or a field count other than `count`.
 */
export function parseTranscript(domain: string, bytes: Uint8Array, count: number): Uint8Array[] {
  if (!hasTranscriptPrefix(domain, bytes)) refuse('transcript prefix');
  let offset = domain.length + 1;
  const fields: Uint8Array[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (offset < bytes.length) {
    if (offset + 9 > bytes.length) refuse('transcript truncated');
    if (view.getUint8(offset) !== fields.length + 1) refuse('transcript tag');
    const length = view.getBigUint64(offset + 1, false);
    offset += 9;
    if (length > BigInt(bytes.length - offset)) refuse('transcript truncated');
    fields.push(bytes.subarray(offset, offset + Number(length)));
    offset += Number(length);
  }
  if (fields.length !== count) refuse('transcript field count');
  return fields;
}

export const MSG1_TAG_GENESIS = 7n;
export const MSG1_TAG_REBIND = 8n;

/** `bound = P || u64be(tag) || u64be(len(msg1)) || msg1` (§1.2). */
export function bindMsg1(preamble: Uint8Array, tag: bigint, msg1: Uint8Array): Uint8Array {
  if (msg1.length === 0) refuse('empty msg1');
  return concat(preamble, u64be(tag), u64be(msg1.length), msg1);
}

/** `DH(domain, v) = SHA512(domain || 0x00 || u64be(len(v)) || v)` (§1.3). */
export function domainHash(domain: string, value: Uint8Array): Uint8Array {
  return SHA512(concat(ascii(domain), u8(0), u64be(value.length), value));
}

/** `K_mac(RS) = Expand(RS, "merkur-rebind/mac", 64)` (§1.4). */
export function macKey(chainingSecret: Uint8Array): Uint8Array {
  if (chainingSecret.length !== 64) refuse('chaining secret length');
  return Expand(chainingSecret, ascii('merkur-rebind/mac'), 64);
}

/** `MAC(RS, domain, t) = HMAC(K_mac(RS), domain || u64be(len(t)) || t)`; domain includes `\0`. */
export function chainMac(
  chainingSecret: Uint8Array,
  domain: string,
  message: Uint8Array,
): Uint8Array {
  return HMAC(macKey(chainingSecret), concat(ascii(domain), u64be(message.length), message));
}

export function verifyChainMac(
  chainingSecret: Uint8Array,
  domain: string,
  message: Uint8Array,
  tag: Uint8Array,
): boolean {
  if (tag.length !== 64) return false;
  return ctEqual(chainMac(chainingSecret, domain, message), tag);
}

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}
