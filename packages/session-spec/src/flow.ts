/** §13 flow segments: keys, segment numbers, admission by the first record, in-order records. */

import { ascii, concat, readU64be, refuse, u8, u64be } from './bytes';
import type { NoiseKeys, Role } from './noise';
import { aeadOpen, aeadSeal, Expand, Extract, noiseNonce } from './primitives';
import { ReplayWindow } from './transport';

export const FLOW_TAG_LENGTH = 16;
export const FLOW_RECORD_PLAINTEXT_MAX = 16_448;
/** Record 0: the segment's u64 start offset, sealed. */
export const FLOW_START_RECORD_LENGTH = 8 + FLOW_TAG_LENGTH;
const EMPTY = new Uint8Array(0);

interface FlowKeys {
  readonly sendSeed: Uint8Array;
  readonly receiveSeed: Uint8Array;
}

/** `seed(key, dir)`. */
function directionSeed(epoch: Uint8Array, key: Uint8Array, direction: number): Uint8Array {
  return Expand(Extract(epoch, key), concat(ascii('merkur.flow.direction\0'), u8(direction)), 64);
}

/** `K_s(seed, flow, s)`. */
function segmentKey(seed: Uint8Array, flow: bigint, segment: bigint): Uint8Array {
  if (segment === 0n) refuse('segment zero');
  return Expand(seed, concat(ascii('merkur.flow.segment\0'), u64be(flow), u64be(segment)), 32);
}

/** §13.1: the §10.1 direction bytes over the Split keys. */
export function flowKeys(
  role: Role,
  keys: Pick<NoiseKeys, 'k1' | 'k2' | 'handshakeHash'>,
): FlowKeys {
  const epoch = keys.handshakeHash;
  if (epoch.length !== 64) refuse('epoch length');
  const initiator = role === 'initiator';
  return {
    sendSeed: directionSeed(epoch, initiator ? keys.k1 : keys.k2, initiator ? 0 : 1),
    receiveSeed: directionSeed(epoch, initiator ? keys.k2 : keys.k1, initiator ? 1 : 0),
  };
}

/** One segment's records, sealed in order with an empty AD. */
export class SegmentSealer {
  private next = 0n;

  constructor(
    readonly segment: bigint,
    private readonly key: Uint8Array,
  ) {}

  /** Record 0, the segment's start offset in its flow's direction. */
  start(offset: bigint): Uint8Array {
    if (this.next !== 0n) refuse('record 0 is first');
    return this.record(u64be(offset));
  }

  /** A flow record: record 1 or later. */
  seal(plaintext: Uint8Array): Uint8Array {
    if (this.next === 0n) refuse('record 0 is the start offset');
    return this.record(plaintext);
  }

  private record(plaintext: Uint8Array): Uint8Array {
    if (plaintext.length > FLOW_RECORD_PLAINTEXT_MAX) refuse('record length');
    const index = this.next;
    this.next += 1n;
    return aeadSeal(this.key, noiseNonce(index), EMPTY, plaintext);
  }
}

/** Numbers every segment this side sends `1, 2, …` across its flows. */
export class FlowSender {
  private nextSegment = 1n;

  constructor(private readonly keys: FlowKeys) {}

  segment(flow: bigint): SegmentSealer {
    const segment = this.nextSegment;
    this.nextSegment += 1n;
    return new SegmentSealer(segment, segmentKey(this.keys.sendSeed, flow, segment));
  }
}

export type RecordResult =
  | { readonly ok: true; readonly plaintext: Uint8Array }
  | { readonly ok: false; readonly reason: 'refused' | 'dead' };

/** One admitted segment's records, opened strictly in order; the first refusal kills it. */
export class SegmentOpener {
  private next = 0n;
  private dead = false;

  constructor(private readonly key: Uint8Array) {}

  open(record: Uint8Array): RecordResult {
    if (this.dead) return { ok: false, reason: 'dead' };
    const length = record.length - FLOW_TAG_LENGTH;
    const plaintext =
      length >= 0 && length <= FLOW_RECORD_PLAINTEXT_MAX
        ? aeadOpen(this.key, noiseNonce(this.next), EMPTY, record)
        : undefined;
    if (plaintext === undefined) {
      this.dead = true;
      return { ok: false, reason: 'dead' };
    }
    this.next += 1n;
    return { ok: true, plaintext };
  }
}

/** An admitted segment: its opener, past record 0, and the flow offset it starts at. */
export interface OpenedSegment {
  readonly opener: SegmentOpener;
  readonly offset: bigint;
}

/** Admits each peer segment number once, and only when its first record opens. */
export class FlowReceiver {
  private readonly admitted = new ReplayWindow();

  constructor(private readonly keys: FlowKeys) {}

  admit(flow: bigint, segment: bigint, first: Uint8Array): OpenedSegment {
    if (segment === 0n) refuse('segment zero');
    if (first.length !== FLOW_START_RECORD_LENGTH) refuse('record 0 length');
    if (!this.admitted.admits(segment)) refuse('segment replayed');
    const opener = new SegmentOpener(segmentKey(this.keys.receiveSeed, flow, segment));
    const opened = opener.open(first);
    if (!opened.ok) refuse('record 0');
    this.admitted.accept(segment);
    return { opener, offset: readU64be(opened.plaintext, 0) };
  }
}
