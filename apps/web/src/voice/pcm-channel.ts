/**
 * The capture channel between the audio thread and the voice worker.
 *
 * One SharedArrayBuffer, created once by the main thread and handed to both
 * realms: a ring of 16 kHz float samples and a few control words. The ring is
 * addressed by *absolute* sample index within the utterance, so the reader
 * names a window `[from, to)` and copies it out whatever has wrapped.
 *
 * Nothing the reader may still read is ever overwritten. The reader publishes
 * `RETAINED`, the oldest sample it will read again (its decode window's
 * start), and the producer writes no further than one ring past it. A reader a
 * whole ring behind the microphone ends the utterance where the ring is full,
 * exactly as a commit there would: what was said is decoded whole, and nothing
 * after it is recorded over it.
 *
 * The buffer is owned by neither realm: capture does not wait for the worker
 * to exist, and a press while the model is still loading loses nothing.
 *
 * Wake proof (one reader, the voice worker; producers on the audio thread and
 * the main thread). A producer edge stores its state (`WRITTEN`, `ENDED_AT`,
 * `STATE`), takes `PARKED` with one exchange, bumps `WAKE`, and notifies when
 * the exchange took 1. The reader snapshots `WAKE`, sets `PARKED`, re-reads the
 * state it waits on, and parks on the snapshot. In the sequentially consistent
 * order of these atomics, take an edge whose state the re-read missed: its
 * stores follow the re-read, so its exchange follows the `PARKED` store and its
 * bump follows the snapshot.
 *
 * - The park starts after the bump: `waitAsync` sees `WAKE` moved and returns.
 * - The park starts before it, and the exchange took the 1: the notify follows
 *   the bump and wakes the parked reader.
 * - The park starts before it, and the exchange took 0: another edge's exchange
 *   took the 1 after the `PARKED` store, so its bump follows the snapshot too,
 *   and one of the two cases above holds for that edge.
 *
 * Both orders matter. A load then a store of `PARKED` lets a producer that read
 * 1 for an earlier park clear this park's flag, and a bump before the exchange
 * lets an edge take this park's flag with a bump the snapshot already counted;
 * either way every later edge skips its notify and the reader never wakes.
 */

import { WHISPER_SAMPLE_RATE } from './resampler';

/** Twice Whisper's 30 s window. */
export const PCM_CAPACITY = 60 * WHISPER_SAMPLE_RATE;

const WRITTEN = 0;
const WAKE = 1;
const PARKED = 2;
/** Absolute sample count at the end of a committed utterance; -1 while open. */
const ENDED_AT = 3;
/** Peak amplitude since the meter last took it, in 1/65536 of full scale. */
const LEVEL = 4;
const STATE = 5;
const UTTERANCE = 6;
/** The oldest sample of the utterance the reader will still read (`retainFrom`). */
const RETAINED = 7;
const CONTROL_WORDS = 8;
const CONTROL_BYTES = CONTROL_WORDS * Int32Array.BYTES_PER_ELEMENT;

export const UTTERANCE_IDLE = 0;
export const UTTERANCE_OPEN = 1;
/** The user committed; the producer has written everything up to `ENDED_AT`. */
export const UTTERANCE_ENDED = 2;
export const UTTERANCE_CANCELLED = 3;
export type UtteranceState =
  | typeof UTTERANCE_IDLE
  | typeof UTTERANCE_OPEN
  | typeof UTTERANCE_ENDED
  | typeof UTTERANCE_CANCELLED;

export interface PcmChannel {
  readonly buffer: SharedArrayBuffer;
  readonly control: Int32Array;
  readonly samples: Float32Array;
}

export function createPcmChannel(): PcmChannel {
  return pcmChannelFrom(
    new SharedArrayBuffer(CONTROL_BYTES + PCM_CAPACITY * Float32Array.BYTES_PER_ELEMENT),
  );
}

/** The same views over a buffer another realm created. */
export function pcmChannelFrom(buffer: SharedArrayBuffer): PcmChannel {
  return {
    buffer,
    control: new Int32Array(buffer, 0, CONTROL_WORDS),
    samples: new Float32Array(buffer, CONTROL_BYTES, PCM_CAPACITY),
  };
}

function wake(control: Int32Array): void {
  const parked = Atomics.exchange(control, PARKED, 0) === 1;
  Atomics.add(control, WAKE, 1);
  if (parked) Atomics.notify(control, WAKE);
}

// ── Main thread: utterance lifetime ─────────────────────────────────────────

/**
 * Open a new utterance before capture starts. The id lets the reader tell a
 * new utterance from the one it was decoding, without a message.
 */
export function openUtterance(channel: PcmChannel): number {
  const { control } = channel;
  Atomics.store(control, WRITTEN, 0);
  Atomics.store(control, ENDED_AT, -1);
  Atomics.store(control, LEVEL, 0);
  const id = Atomics.add(control, UTTERANCE, 1) + 1;
  Atomics.store(control, RETAINED, retainedAtOpen(id));
  Atomics.store(control, STATE, UTTERANCE_OPEN);
  wake(control);
  return id;
}

/** Discard the utterance. Takes effect at the reader's next check, mid-decode included. */
export function cancelUtterance(channel: PcmChannel): void {
  Atomics.store(channel.control, STATE, UTTERANCE_CANCELLED);
  wake(channel.control);
}

// ── Audio thread: producer ──────────────────────────────────────────────────

/** The utterance is not open: nothing was appended. */
export const APPEND_CLOSED = 0;
export const APPEND_OPEN = 1;
/**
 * The ring is a whole ring ahead of the reader: the utterance ended where it
 * filled, and the samples that did not fit were dropped.
 */
export const APPEND_FULL = 2;
export type AppendResult = typeof APPEND_CLOSED | typeof APPEND_OPEN | typeof APPEND_FULL;

/** Append one quantum's resampled samples. */
export function appendSamples(
  channel: PcmChannel,
  source: Float32Array,
  count: number,
  peak: number,
): AppendResult {
  const { control, samples } = channel;
  if (Atomics.load(control, STATE) !== UTTERANCE_OPEN) return APPEND_CLOSED;
  const start = Atomics.load(control, WRITTEN);
  // The reader only ever moves `RETAINED` forward within an utterance, so a
  // stale read of it leaves less room, never more; below zero is the marker
  // `openUtterance` leaves, the first sample.
  const room = Math.max(0, Atomics.load(control, RETAINED)) + PCM_CAPACITY - start;
  const accepted = Math.min(count, room);
  let written = start;
  for (let index = 0; index < accepted; index += 1) {
    samples[written % PCM_CAPACITY] = source[index] ?? 0;
    written += 1;
  }
  // The meter reads once a frame and a quantum is under 3 ms, so the slot holds
  // the loudest peak since it was last taken: no syllable falls between frames.
  const level = Math.min(65_536, Math.round(peak * 65_536));
  let held = Atomics.load(control, LEVEL);
  while (level > held) {
    const seen = Atomics.compareExchange(control, LEVEL, held, level);
    if (seen === held) break;
    held = seen;
  }
  Atomics.store(control, WRITTEN, written);
  if (accepted < count) {
    // Ended as a commit at the last sample that fits would end it, so the
    // reader decodes all of it; a cancel that raced this wins.
    return closeOpen(control) ? APPEND_FULL : APPEND_CLOSED;
  }
  wake(control);
  return APPEND_OPEN;
}

/** Ends the open utterance at `WRITTEN`; a cancel that landed first stands. */
function closeOpen(control: Int32Array): boolean {
  Atomics.store(control, ENDED_AT, Atomics.load(control, WRITTEN));
  const ended =
    Atomics.compareExchange(control, STATE, UTTERANCE_OPEN, UTTERANCE_ENDED) === UTTERANCE_OPEN;
  wake(control);
  return ended;
}

/**
 * The exact end of utterance `id`: everything captured up to the quantum the
 * stop request reached is in the ring. No tail timer. Returns false, changing
 * nothing, when `id` is not the open utterance: it was cancelled, and another
 * may have opened since.
 */
export function endUtterance(channel: PcmChannel, id: number): boolean {
  const { control } = channel;
  if (Atomics.load(control, UTTERANCE) !== id) return false;
  if (Atomics.load(control, STATE) !== UTTERANCE_OPEN) return false;
  return closeOpen(control);
}

/**
 * What `openUtterance` publishes as utterance `id`'s retained sample: its first,
 * in a form no other utterance's reader can hold.
 */
export function retainedAtOpen(id: number): number {
  return -id;
}

/**
 * The reader will read its utterance from `sample` on, so the producer may
 * reuse the ring behind it. `held` is what the reader last published for this
 * utterance (`retainedAtOpen(id)` at first). A compare-and-exchange, so a
 * reader still finishing an utterance the main thread has since replaced
 * writes nothing over the new one's. Returns what the reader now holds.
 */
export function retainFrom(channel: PcmChannel, held: number, sample: number): number {
  return Atomics.compareExchange(channel.control, RETAINED, held, sample) === held ? sample : held;
}

// ── Readers ─────────────────────────────────────────────────────────────────

export interface UtteranceSnapshot {
  readonly utterance: number;
  readonly state: UtteranceState;
  readonly written: number;
  /** -1 until the utterance is ended. */
  readonly endedAt: number;
}

export function snapshotUtterance(channel: PcmChannel): UtteranceSnapshot {
  const { control } = channel;
  return {
    utterance: Atomics.load(control, UTTERANCE),
    state: utteranceState(channel),
    written: Atomics.load(control, WRITTEN),
    endedAt: Atomics.load(control, ENDED_AT),
  };
}

export function utteranceState(channel: PcmChannel): UtteranceState {
  // SAFETY: the slot holds only what this module stores there, each an `UtteranceState`, and
  // starts at `UTTERANCE_IDLE`, the zero a new `SharedArrayBuffer` holds.
  return Atomics.load(channel.control, STATE) as UtteranceState;
}

/** The current utterance's id; allocation-free, for an abort check run per graph node. */
export function utteranceId(channel: PcmChannel): number {
  return Atomics.load(channel.control, UTTERANCE);
}

/** Samples of the utterance written so far; allocation-free, as `utteranceId`. */
export function writtenSamples(channel: PcmChannel): number {
  return Atomics.load(channel.control, WRITTEN);
}

/** The loudest peak since the last call, in [0, 1], for the meter; resets it. */
export function takeCaptureLevel(channel: PcmChannel): number {
  return Atomics.exchange(channel.control, LEVEL, 0) / 65_536;
}

/**
 * Copy samples `[from, to)` into `dest` from `destOffset`. The window must lie
 * within the last `PCM_CAPACITY` samples written.
 */
export function readSamples(
  channel: PcmChannel,
  from: number,
  to: number,
  dest: Float32Array,
  destOffset = 0,
): void {
  const { samples } = channel;
  if (to - from > PCM_CAPACITY) throw new Error('PCM window exceeds the ring');
  const start = from % PCM_CAPACITY;
  const length = to - from;
  const firstRun = Math.min(length, PCM_CAPACITY - start);
  dest.set(samples.subarray(start, start + firstRun), destOffset);
  if (firstRun < length) dest.set(samples.subarray(0, length - firstRun), destOffset + firstRun);
}

/**
 * Resolve once anything a reader waits on differs from `seen`: more samples,
 * the end, a cancel, or a new utterance.
 */
export async function waitForChange(channel: PcmChannel, seen: UtteranceSnapshot): Promise<void> {
  const { control } = channel;
  for (;;) {
    const snapshot = Atomics.load(control, WAKE);
    Atomics.store(control, PARKED, 1);
    if (changed(channel, seen)) {
      Atomics.store(control, PARKED, 0);
      return;
    }
    const result = Atomics.waitAsync(control, WAKE, snapshot);
    if (result.async) await result.value;
    if (changed(channel, seen)) return;
  }
}

function changed(channel: PcmChannel, seen: UtteranceSnapshot): boolean {
  const { control } = channel;
  return (
    Atomics.load(control, UTTERANCE) !== seen.utterance ||
    Atomics.load(control, STATE) !== seen.state ||
    Atomics.load(control, WRITTEN) !== seen.written
  );
}
