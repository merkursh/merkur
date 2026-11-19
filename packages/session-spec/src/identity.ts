/** §2.1 ML-KEM-1024, §2.2 ML-DSA-87, §2.3 composite daemon identity, §2.4 commitments. */

import { p256 } from '@noble/curves/nist.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { ascii, concat, refuse, u32be, u64le } from './bytes';
import { SHA256, SHA512 } from './primitives';

export const MLKEM_EK = 1568;
export const MLKEM_DK = 3168;
export const MLKEM_CT = 1568;
export const MLKEM_SS = 32;
export const MLDSA_PK = 2592;
export const MLDSA_SIG = 4627;
export const P256_PK = 65;
export const P256_SIG = 64;

export const CTX = {
  sessionAuthorization: 'merkur-session-authorization',
  browserDelegation: 'merkur-browser-delegation',
  daemonBinding: 'merkur-daemon-binding',
  sessionDelegation: 'merkur-session-delegation',
  sessionReady: 'merkur-session-ready',
  daemonControl: 'merkur-daemon-control',
} as const;

export interface KemKeyPair {
  readonly ek: Uint8Array;
  readonly dk: Uint8Array;
}

/** `ML-KEM.KeyGen_internal(d, z)` from a 64-byte seed. */
export function kemKeygen(seed: Uint8Array): KemKeyPair {
  if (seed.length !== 64) refuse('kem seed length');
  const { publicKey, secretKey } = ml_kem1024.keygen(seed);
  return { ek: publicKey, dk: secretKey };
}

/** Encapsulation with the modulus check (noble runs it and throws). */
export interface Encapsulation {
  readonly ct: Uint8Array;
  readonly ss: Uint8Array;
}

export function kemEncapsulate(ek: Uint8Array, m: Uint8Array): Encapsulation {
  if (ek.length !== MLKEM_EK || m.length !== 32) refuse('kem encapsulate input');
  try {
    const { cipherText, sharedSecret } = ml_kem1024.encapsulate(ek, m);
    return { ct: cipherText, ss: sharedSecret };
  } catch {
    refuse('kem ek check');
  }
}

/** Decapsulation with the `H(ek)` decapsulation-key check (noble runs it and throws). */
export function kemDecapsulate(ct: Uint8Array, dk: Uint8Array): Uint8Array {
  if (ct.length !== MLKEM_CT || dk.length !== MLKEM_DK) refuse('kem decapsulate input');
  try {
    return ml_kem1024.decapsulate(ct, dk);
  } catch {
    refuse('kem dk check');
  }
}

export interface MlDsaKeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

export function mlDsaKeygen(seed: Uint8Array): MlDsaKeyPair {
  if (seed.length !== 32) refuse('mldsa seed length');
  return ml_dsa87.keygen(seed);
}

export function mlDsaSign(
  secretKey: Uint8Array,
  message: Uint8Array,
  context: string,
  rnd: Uint8Array,
): Uint8Array {
  if (rnd.length !== 32) refuse('mldsa rnd length');
  return ml_dsa87.sign(message, secretKey, { context: ascii(context), extraEntropy: rnd });
}

export function mlDsaVerify(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
  context: string,
): boolean {
  if (publicKey.length !== MLDSA_PK || signature.length !== MLDSA_SIG) return false;
  try {
    return ml_dsa87.verify(signature, message, publicKey, { context: ascii(context) });
  } catch {
    return false;
  }
}

const P256_N = p256.Point.CURVE().n;

/** §2.3 software P-256 scalar from the 32-byte identity seed. */
export function deriveP256Scalar(seed: Uint8Array): Uint8Array {
  for (let c = 0; c <= 0xffff_ffff; c += 1) {
    const info = concat(ascii('merkur-daemon-identity-p256\0'), u32be(c));
    const candidate = hkdf(sha512, seed, new Uint8Array(0), info, 32);
    let value = 0n;
    for (const byte of candidate) value = (value << 8n) | BigInt(byte);
    if (value > 0n && value < P256_N) return candidate;
  }
  refuse('p256 derivation exhausted');
}

export function p256PublicKey(scalar: Uint8Array): Uint8Array {
  return p256.getPublicKey(scalar, false);
}

/** `D = SHA256(ctx || u64le(len(T)) || T)`. */
export function p256Prehash(context: string, message: Uint8Array): Uint8Array {
  return SHA256(concat(ascii(context), u64le(message.length), message));
}

export function p256Sign(scalar: Uint8Array, context: string, message: Uint8Array): Uint8Array {
  return p256.sign(p256Prehash(context, message), scalar, { prehash: false, lowS: true });
}

/** Raw `r || s`, low-S, uncompressed 65-byte key that is a curve point. */
export function p256Verify(
  publicKey: Uint8Array,
  context: string,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (publicKey.length !== P256_PK || publicKey[0] !== 0x04 || signature.length !== P256_SIG) {
    return false;
  }
  try {
    p256.Point.fromBytes(publicKey).assertValidity();
    return p256.verify(signature, p256Prehash(context, message), publicKey, {
      prehash: false,
      lowS: true,
      format: 'compact',
    });
  } catch {
    return false;
  }
}

export interface DaemonIdentity {
  readonly seed: Uint8Array;
  readonly mldsa: MlDsaKeyPair;
  readonly p256Scalar: Uint8Array;
  readonly p256Public: Uint8Array;
}

export function daemonIdentityFromSeed(seed: Uint8Array): DaemonIdentity {
  const scalar = deriveP256Scalar(seed);
  return {
    seed: seed.slice(),
    mldsa: mlDsaKeygen(seed),
    p256Scalar: scalar,
    p256Public: p256PublicKey(scalar),
  };
}

export interface CompositeSignature {
  readonly mldsa: Uint8Array;
  readonly p256: Uint8Array;
}

export function compositeSign(
  identity: DaemonIdentity,
  context: string,
  message: Uint8Array,
  rnd: Uint8Array,
): CompositeSignature {
  return {
    mldsa: mlDsaSign(identity.mldsa.secretKey, message, context, rnd),
    p256: p256Sign(identity.p256Scalar, context, message),
  };
}

/** Both halves MUST verify. P-256 first, as §12.3 step 3 orders it. */
export function compositeVerify(
  mldsaPublic: Uint8Array,
  p256Public: Uint8Array,
  context: string,
  message: Uint8Array,
  signature: CompositeSignature,
): boolean {
  return (
    p256Verify(p256Public, context, message, signature.p256) &&
    mlDsaVerify(mldsaPublic, message, signature.mldsa, context)
  );
}

/** `k = SHA512("merkur-daemon-identity-key\0" || mldsa_pk || p256_pk)`. */
export function identityCommitment(mldsaPublic: Uint8Array, p256Public: Uint8Array): Uint8Array {
  if (mldsaPublic.length !== MLDSA_PK || p256Public.length !== P256_PK) refuse('identity key size');
  return SHA512(concat(ascii('merkur-daemon-identity-key\0'), mldsaPublic, p256Public));
}

/** `q = SHA512("merkur-session-request\0" || client_nonce || ek)`. */
export function requestCommitment(clientNonce: Uint8Array, ek: Uint8Array): Uint8Array {
  if (clientNonce.length !== 32 || ek.length !== MLKEM_EK) refuse('request commitment input');
  return SHA512(concat(ascii('merkur-session-request\0'), clientNonce, ek));
}

/** `SHA512("merkur-user-root-key\0" || rootPublicKey)`. */
export function rootKeyCommitment(rootPublicKey: Uint8Array): Uint8Array {
  return SHA512(concat(ascii('merkur-user-root-key\0'), rootPublicKey));
}
