/** §10 content transfer: keys, descriptor, header and chunk records, receiver checks. */

import { ascii, concat, ctEqual, readU32be, readU64be, refuse, u8, u32be, u64be } from './bytes';
import type { NoiseKeys, Role } from './noise';
import { aeadOpen, aeadSeal, Expand, Extract, noiseNonce } from './primitives';

export const CHUNK_SIZE = 16_384;
export const DESCRIPTOR_LENGTH = 84;
export const HEADER_LENGTH = 108;
export const OBJECT_MAX = 8_388_608;
export const FINITE_CONTENT_CHANNEL = 0x80 | 0x07;

export interface Descriptor {
  readonly request: bigint;
  readonly source: Uint8Array;
  readonly object: Uint8Array;
  readonly objectBytes: number;
  readonly first: number;
  readonly count: number;
}

export function chunkCount(objectBytes: number): number {
  return Math.ceil(objectBytes / CHUNK_SIZE);
}

function checkDescriptor(descriptor: Descriptor): void {
  if (descriptor.request === 0n) refuse('descriptor request');
  if (descriptor.source.length !== 32 || descriptor.object.length !== 32) refuse('descriptor ids');
  if (descriptor.objectBytes < 1 || descriptor.objectBytes > OBJECT_MAX) refuse('descriptor size');
  if (descriptor.count < 1) refuse('descriptor count');
  if (descriptor.first + descriptor.count > chunkCount(descriptor.objectBytes)) {
    refuse('descriptor range');
  }
}

export function encodeDescriptor(descriptor: Descriptor): Uint8Array {
  checkDescriptor(descriptor);
  return concat(
    u64be(descriptor.request),
    descriptor.source,
    descriptor.object,
    u32be(descriptor.objectBytes),
    u32be(descriptor.first),
    u32be(descriptor.count),
  );
}

export function decodeDescriptor(bytes: Uint8Array): Descriptor {
  if (bytes.length !== DESCRIPTOR_LENGTH) refuse('descriptor length');
  const descriptor: Descriptor = {
    request: readU64be(bytes, 0),
    source: bytes.slice(8, 40),
    object: bytes.slice(40, 72),
    objectBytes: readU32be(bytes, 72),
    first: readU32be(bytes, 76),
    count: readU32be(bytes, 80),
  };
  checkDescriptor(descriptor);
  return descriptor;
}

/** Chunk `i` of the range: `min(16384, object_bytes − (first + i)·16384)`. */
export function chunkLength(descriptor: Descriptor, index: number): number {
  return Math.min(CHUNK_SIZE, descriptor.objectBytes - (descriptor.first + index) * CHUNK_SIZE);
}

/** `seed(key, dir)`. */
export function directionSeed(epoch: Uint8Array, key: Uint8Array, direction: number): Uint8Array {
  const prk = Extract(epoch, key);
  return Expand(prk, concat(ascii('merkur.content.direction\0'), u8(direction)), 64);
}

/** `K_t(seed, t)`. */
export function transferKey(seed: Uint8Array, transfer: bigint): Uint8Array {
  if (transfer === 0n) refuse('transfer zero');
  return Expand(seed, concat(ascii('merkur.content.transfer\0'), u64be(transfer)), 32);
}

function headerAad(epoch: Uint8Array, direction: number, transfer: bigint): Uint8Array {
  return concat(ascii('merkur.content.descriptor\0'), epoch, u8(direction), u64be(transfer));
}

function chunkAad(
  epoch: Uint8Array,
  direction: number,
  transfer: bigint,
  descriptor: Uint8Array,
  index: number,
  length: number,
): Uint8Array {
  return concat(
    ascii('merkur.content.chunk\0'),
    epoch,
    u8(direction),
    u64be(transfer),
    descriptor,
    u32be(index),
    u32be(length),
  );
}

interface DirectionKeys {
  readonly epoch: Uint8Array;
  readonly sendSeed: Uint8Array;
  readonly sendDirection: number;
  readonly receiveSeed: Uint8Array;
  readonly receiveDirection: number;
}

/** §10.1 table. */
export function contentKeys(
  role: Role,
  keys: Pick<NoiseKeys, 'k1' | 'k2' | 'handshakeHash'>,
): DirectionKeys {
  const epoch = keys.handshakeHash;
  if (epoch.length !== 64) refuse('epoch length');
  const initiator = role === 'initiator';
  const sendDirection = initiator ? 0 : 1;
  const receiveDirection = initiator ? 1 : 0;
  return {
    epoch,
    sendSeed: directionSeed(epoch, initiator ? keys.k1 : keys.k2, sendDirection),
    sendDirection,
    receiveSeed: directionSeed(epoch, initiator ? keys.k2 : keys.k1, receiveDirection),
    receiveDirection,
  };
}

export interface SealedTransfer {
  readonly header: Uint8Array;
  readonly chunks: readonly Uint8Array[];
  /** `(0x80|0x07) || total:u32be || header || chunks…`. */
  readonly stream: Uint8Array;
}

export class ContentSender {
  private nextTransfer = 1n;

  constructor(private readonly keys: DirectionKeys) {}

  /** Seals one range; `chunks[i]` is the plaintext of range chunk `i`. */
  seal(descriptor: Descriptor, chunks: readonly Uint8Array[], transfer?: bigint): SealedTransfer {
    const encoded = encodeDescriptor(descriptor);
    if (chunks.length !== descriptor.count) refuse('chunk count');
    const t = transfer ?? this.nextTransfer;
    if (transfer === undefined) this.nextTransfer += 1n;
    const key = transferKey(this.keys.sendSeed, t);
    const direction = this.keys.sendDirection;
    const header = concat(
      u64be(t),
      aeadSeal(key, noiseNonce(0n), headerAad(this.keys.epoch, direction, t), encoded),
    );
    const records = chunks.map((plaintext, index) => {
      if (plaintext.length !== chunkLength(descriptor, index)) refuse('chunk length');
      const aad = chunkAad(this.keys.epoch, direction, t, encoded, index, plaintext.length);
      return concat(u32be(index), aeadSeal(key, noiseNonce(BigInt(index) + 1n), aad, plaintext));
    });
    const body = concat(header, ...records);
    return {
      header,
      chunks: records,
      stream: concat(u8(FINITE_CONTENT_CHANNEL), u32be(body.length), body),
    };
  }
}

export type ChunkResult =
  | { readonly ok: true; readonly index: number; readonly plaintext: Uint8Array }
  | { readonly ok: false; readonly reason: 'duplicate' | 'refused' };

export class AdmittedTransfer {
  private readonly received = new Set<number>();

  constructor(
    readonly transfer: bigint,
    readonly descriptor: Descriptor,
    private readonly encoded: Uint8Array,
    private readonly key: Uint8Array,
    private readonly epoch: Uint8Array,
    private readonly direction: number,
  ) {}

  openChunk(record: Uint8Array): ChunkResult {
    if (record.length < 4) return { ok: false, reason: 'refused' };
    const index = readU32be(record, 0);
    if (index >= this.descriptor.count) return { ok: false, reason: 'refused' };
    const length = chunkLength(this.descriptor, index);
    if (record.length !== length + 20) return { ok: false, reason: 'refused' };
    const aad = chunkAad(this.epoch, this.direction, this.transfer, this.encoded, index, length);
    const plaintext = aeadOpen(this.key, noiseNonce(BigInt(index) + 1n), aad, record.subarray(4));
    if (plaintext === undefined) return { ok: false, reason: 'refused' };
    if (this.received.has(index)) return { ok: false, reason: 'duplicate' };
    this.received.add(index);
    return { ok: true, index, plaintext };
  }

  get complete(): boolean {
    return this.received.size === this.descriptor.count;
  }
}

export class ContentReceiver {
  private readonly seen = new Set<bigint>();
  private readonly outstanding: Uint8Array[] = [];

  constructor(private readonly keys: DirectionKeys) {}

  /** Registers an outstanding request: the exact descriptor this side asked for. */
  expect(descriptor: Descriptor): void {
    this.outstanding.push(encodeDescriptor(descriptor));
  }

  /** §10.3 header checks in order; throws on refusal. */
  admit(header: Uint8Array): AdmittedTransfer {
    if (header.length !== HEADER_LENGTH) refuse('header length');
    const transfer = readU64be(header, 0);
    if (transfer === 0n) refuse('transfer zero');
    const key = transferKey(this.keys.receiveSeed, transfer);
    const direction = this.keys.receiveDirection;
    const plaintext = aeadOpen(
      key,
      noiseNonce(0n),
      headerAad(this.keys.epoch, direction, transfer),
      header.subarray(8),
    );
    if (plaintext === undefined) refuse('header auth');
    const descriptor = decodeDescriptor(plaintext);
    if (this.seen.has(transfer)) refuse('transfer replay');
    const match = this.outstanding.findIndex((candidate) => ctEqual(candidate, plaintext));
    if (match < 0) refuse('unrequested descriptor');
    this.outstanding.splice(match, 1);
    this.seen.add(transfer);
    return new AdmittedTransfer(transfer, descriptor, plaintext, key, this.keys.epoch, direction);
  }
}

/** Splits a finite stream (§3.2) into header and chunk records using the descriptor's lengths. */
export interface FiniteStream {
  readonly header: Uint8Array;
  /** The chunk records, back to back. */
  readonly body: Uint8Array;
}

export function splitFiniteStream(stream: Uint8Array): FiniteStream {
  if (stream.length < 5 + HEADER_LENGTH || stream[0] !== FINITE_CONTENT_CHANNEL) {
    refuse('finite stream');
  }
  const total = readU32be(stream, 1);
  if (total !== stream.length - 5) refuse('finite total');
  return {
    header: stream.subarray(5, 5 + HEADER_LENGTH),
    body: stream.subarray(5 + HEADER_LENGTH),
  };
}
