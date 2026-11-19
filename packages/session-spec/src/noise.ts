/** `Noise_XXpsk3_25519_ChaChaPoly_SHA512` of §5, with the checkpoint of §5.3. */

import { ascii, concat, refuse } from './bytes';
import {
  aeadOpen,
  aeadSeal,
  HMAC,
  noiseNonce,
  randomBytes,
  SHA512,
  x25519Public,
  x25519Shared,
} from './primitives';

export const PROTOCOL_NAME = 'Noise_XXpsk3_25519_ChaChaPoly_SHA512';
const HASHLEN = 64;

function hkdf(ck: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array, Uint8Array] {
  const t = HMAC(ck, ikm);
  const o1 = HMAC(t, Uint8Array.of(0x01));
  const o2 = HMAC(t, concat(o1, Uint8Array.of(0x02)));
  const o3 = HMAC(t, concat(o2, Uint8Array.of(0x03)));
  return [o1, o2, o3];
}

class SymmetricState {
  h: Uint8Array;
  ck: Uint8Array;
  k: Uint8Array | undefined = undefined;
  n = 0n;

  constructor() {
    const name = ascii(PROTOCOL_NAME);
    this.h = concat(name, new Uint8Array(HASHLEN - name.length));
    this.ck = this.h.slice();
  }

  mixHash(data: Uint8Array): void {
    this.h = SHA512(concat(this.h, data));
  }

  mixKey(ikm: Uint8Array): void {
    const [o1, o2] = hkdf(this.ck, ikm);
    this.ck = o1;
    this.k = o2.slice(0, 32);
    this.n = 0n;
  }

  mixKeyAndHash(ikm: Uint8Array): void {
    const [o1, o2, o3] = hkdf(this.ck, ikm);
    this.ck = o1;
    this.mixHash(o2);
    this.k = o3.slice(0, 32);
    this.n = 0n;
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext =
      this.k === undefined ? plaintext : aeadSeal(this.k, noiseNonce(this.n), this.h, plaintext);
    if (this.k !== undefined) this.n += 1n;
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    let plaintext = ciphertext;
    if (this.k !== undefined) {
      const opened = aeadOpen(this.k, noiseNonce(this.n), this.h, ciphertext);
      if (opened === undefined) refuse('noise decrypt');
      plaintext = opened;
      this.n += 1n;
    }
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [Uint8Array, Uint8Array] {
    const [o1, o2] = hkdf(this.ck, new Uint8Array(0));
    return [o1.slice(0, 32), o2.slice(0, 32)];
  }
}

/** §5.3: role-independent, taken after message 2, before the PSK. */
export interface Checkpoint {
  readonly hash: Uint8Array;
  readonly c1: Uint8Array;
  readonly c2: Uint8Array;
}

export interface NoiseKeys {
  /** Initiator-to-responder key. */
  readonly k1: Uint8Array;
  /** Responder-to-initiator key. */
  readonly k2: Uint8Array;
  /** The final `h`, the handshake hash (content epoch, §10). */
  readonly handshakeHash: Uint8Array;
  /** The peer's static public key. */
  readonly remoteStatic: Uint8Array;
}

export type Role = 'initiator' | 'responder';

export interface HandshakeOptions {
  readonly role: Role;
  readonly staticPrivate: Uint8Array;
  readonly prologue: Uint8Array;
  /** Tests pin it; production draws it fresh. */
  readonly ephemeralPrivate?: Uint8Array;
  /** Present from the start only in the vector's configuration (§5.4). */
  readonly psk?: Uint8Array;
}

/**
 * One XXpsk3 handshake. Messages are numbered 1..3; each side calls its three operations in
 * order, and `installPsk` before message 3 if the PSK was not given up front.
 */
export class NoiseHandshake {
  readonly role: Role;
  private readonly ss = new SymmetricState();
  private readonly s: Uint8Array;
  private readonly sPub: Uint8Array;
  private readonly e: Uint8Array;
  private readonly ePub: Uint8Array;
  private re: Uint8Array | undefined;
  private rs: Uint8Array | undefined;
  private psk: Uint8Array | undefined;
  private step = 1;
  private failed = false;
  private checkpointValue: Checkpoint | undefined;

  constructor(options: HandshakeOptions) {
    if (options.staticPrivate.length !== 32) refuse('static key length');
    this.role = options.role;
    this.s = options.staticPrivate.slice();
    this.sPub = x25519Public(this.s);
    this.e = (options.ephemeralPrivate ?? randomBytes(32)).slice();
    if (this.e.length !== 32) refuse('ephemeral key length');
    this.ePub = x25519Public(this.e);
    if (options.psk !== undefined) this.installPsk(options.psk);
    this.ss.mixHash(options.prologue);
  }

  get staticPublic(): Uint8Array {
    return this.sPub.slice();
  }

  installPsk(psk: Uint8Array): void {
    if (psk.length !== 32) refuse('psk length');
    if (this.step > 3) refuse('psk after message 3');
    this.psk = psk.slice();
  }

  /** The §5.3 checkpoint; available once message 2 has been written or read. */
  get checkpoint(): Checkpoint {
    if (this.checkpointValue === undefined) refuse('no checkpoint');
    return this.checkpointValue;
  }

  private guard(step: number, writer: Role): void {
    if (this.failed) refuse('handshake failed');
    if (this.step !== step) refuse('handshake out of order');
    // XX: the initiator writes the odd messages, the responder the even one.
    if ((step % 2 === 1) !== (writer === 'initiator')) refuse('pattern writer');
  }

  private takeCheckpoint(): void {
    const [c1, c2] = this.ss.split();
    this.checkpointValue = { hash: this.ss.h.slice(), c1, c2 };
  }

  private dh(privateKey: Uint8Array, publicKey: Uint8Array | undefined): Uint8Array {
    if (publicKey === undefined) refuse('missing remote key');
    return x25519Shared(privateKey, publicKey);
  }

  /** Writes the next message this role sends. */
  writeMessage(payload: Uint8Array = new Uint8Array(0)): Uint8Array {
    const parts: Uint8Array[] = [];
    try {
      if (this.step === 1 && this.role === 'initiator') {
        this.guard(1, 'initiator');
        parts.push(this.ePub);
        this.ss.mixHash(this.ePub);
        this.ss.mixKey(this.ePub);
        parts.push(this.ss.encryptAndHash(payload));
      } else if (this.step === 2 && this.role === 'responder') {
        this.guard(2, 'responder');
        parts.push(this.ePub);
        this.ss.mixHash(this.ePub);
        this.ss.mixKey(this.ePub);
        this.ss.mixKey(this.dh(this.e, this.re));
        parts.push(this.ss.encryptAndHash(this.sPub));
        this.ss.mixKey(this.dh(this.s, this.re));
        parts.push(this.ss.encryptAndHash(payload));
        this.takeCheckpoint();
      } else if (this.step === 3 && this.role === 'initiator') {
        this.guard(3, 'initiator');
        if (this.psk === undefined) refuse('psk not installed');
        parts.push(this.ss.encryptAndHash(this.sPub));
        this.ss.mixKey(this.dh(this.s, this.re));
        this.ss.mixKeyAndHash(this.psk);
        parts.push(this.ss.encryptAndHash(payload));
      } else {
        refuse('not this role’s turn to write');
      }
    } catch (error) {
      this.failed = true;
      throw error;
    }
    this.step += 1;
    return concat(...parts);
  }

  /** Reads the next message this role receives; returns its payload. */
  readMessage(message: Uint8Array): Uint8Array {
    let payload: Uint8Array;
    try {
      if (this.step === 1 && this.role === 'responder') {
        this.guard(1, 'initiator');
        if (message.length < 32) refuse('message 1 short');
        this.re = message.slice(0, 32);
        this.ss.mixHash(this.re);
        this.ss.mixKey(this.re);
        payload = this.ss.decryptAndHash(message.subarray(32));
      } else if (this.step === 2 && this.role === 'initiator') {
        this.guard(2, 'responder');
        if (message.length < 32 + 48 + 16) refuse('message 2 short');
        this.re = message.slice(0, 32);
        this.ss.mixHash(this.re);
        this.ss.mixKey(this.re);
        this.ss.mixKey(this.dh(this.e, this.re));
        this.rs = this.ss.decryptAndHash(message.subarray(32, 80));
        this.ss.mixKey(this.dh(this.e, this.rs));
        payload = this.ss.decryptAndHash(message.subarray(80));
        this.takeCheckpoint();
      } else if (this.step === 3 && this.role === 'responder') {
        this.guard(3, 'initiator');
        if (this.psk === undefined) refuse('psk not installed');
        if (message.length < 48 + 16) refuse('message 3 short');
        this.rs = this.ss.decryptAndHash(message.subarray(0, 48));
        this.ss.mixKey(this.dh(this.e, this.rs));
        this.ss.mixKeyAndHash(this.psk);
        payload = this.ss.decryptAndHash(message.subarray(48));
      } else {
        refuse('not this role’s turn to read');
      }
    } catch (error) {
      this.failed = true;
      throw error;
    }
    this.step += 1;
    return payload;
  }

  get isComplete(): boolean {
    return this.step === 4 && !this.failed;
  }

  /** §5.4: `(k1, k2) = Split()` and the handshake hash. */
  finish(): NoiseKeys {
    if (!this.isComplete) refuse('handshake incomplete');
    if (this.rs === undefined) refuse('no remote static');
    const [k1, k2] = this.ss.split();
    return { k1, k2, handshakeHash: this.ss.h.slice(), remoteStatic: this.rs.slice() };
  }
}
