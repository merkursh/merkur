import { describe, expect, test } from 'bun:test';
import {
  APPEND_CLOSED,
  APPEND_FULL,
  APPEND_OPEN,
  appendSamples,
  cancelUtterance,
  createPcmChannel,
  endUtterance,
  openUtterance,
  PCM_CAPACITY,
  pcmChannelFrom,
  readSamples,
  retainedAtOpen,
  retainFrom,
  snapshotUtterance,
  takeCaptureLevel,
  UTTERANCE_CANCELLED,
  UTTERANCE_ENDED,
  UTTERANCE_IDLE,
  UTTERANCE_OPEN,
  waitForChange,
} from './pcm-channel';

function ramp(from: number, count: number): Float32Array {
  const out = new Float32Array(count);
  for (let index = 0; index < count; index += 1) out[index] = from + index;
  return out;
}

describe('pcm channel', () => {
  test('nothing is captured before an utterance opens', () => {
    const channel = createPcmChannel();
    expect(snapshotUtterance(channel).state).toBe(UTTERANCE_IDLE);
    expect(appendSamples(channel, ramp(0, 4), 4, 0.5)).toBe(APPEND_CLOSED);
    expect(snapshotUtterance(channel).written).toBe(0);
  });

  test('samples, level and the exact end cross realms through one buffer', () => {
    const producer = createPcmChannel();
    const reader = pcmChannelFrom(producer.buffer);
    const id = openUtterance(producer);
    expect(appendSamples(producer, ramp(0, 43), 43, 0.5)).toBe(APPEND_OPEN);
    expect(appendSamples(producer, ramp(43, 43), 40, 0.25)).toBe(APPEND_OPEN);
    expect(endUtterance(producer, id)).toBe(true);
    // Ended means closed: a quantum that arrives after the stop is not appended.
    expect(appendSamples(producer, ramp(0, 8), 8, 1)).toBe(APPEND_CLOSED);

    const snapshot = snapshotUtterance(reader);
    expect(snapshot).toEqual({ utterance: id, state: UTTERANCE_ENDED, written: 83, endedAt: 83 });
    // The loudest quantum since the meter last looked, and taking it resets it.
    expect(takeCaptureLevel(reader)).toBe(0.5);
    expect(takeCaptureLevel(reader)).toBe(0);
    const out = new Float32Array(83);
    readSamples(reader, 0, 83, out);
    expect(Array.from(out.subarray(80))).toEqual([80, 81, 82]);
  });

  test('reads a window across the ring boundary in order', () => {
    const channel = createPcmChannel();
    const id = openUtterance(channel);
    // The reader keeps up, a ring behind at most.
    let held = retainFrom(channel, retainedAtOpen(id), 10 * 4_000);
    const chunk = 4_000;
    for (let start = 0; start < PCM_CAPACITY + 2 * chunk; start += chunk) {
      expect(appendSamples(channel, ramp(start, chunk), chunk, 0)).toBe(APPEND_OPEN);
    }
    held = retainFrom(channel, held, PCM_CAPACITY - 10);
    const from = PCM_CAPACITY - 10;
    const out = new Float32Array(20);
    readSamples(channel, from, from + 20, out);
    expect(Array.from(out)).toEqual(Array.from(ramp(from, 20)));
    expect(() => readSamples(channel, 0, PCM_CAPACITY + 1, new Float32Array(1))).toThrow();
  });

  test('a new utterance restarts the count and a cancel is visible at once', () => {
    const channel = createPcmChannel();
    const first = openUtterance(channel);
    appendSamples(channel, ramp(0, 10), 10, 0);
    const second = openUtterance(channel);
    expect(second).toBe(first + 1);
    expect(snapshotUtterance(channel)).toMatchObject({ state: UTTERANCE_OPEN, written: 0 });
    cancelUtterance(channel);
    expect(snapshotUtterance(channel).state).toBe(UTTERANCE_CANCELLED);
    expect(appendSamples(channel, ramp(0, 4), 4, 0)).toBe(APPEND_CLOSED);
  });

  test('a ring a whole ring ahead of the reader ends the utterance where it filled', () => {
    const channel = createPcmChannel();
    const id = openUtterance(channel);
    const quantum = 43;
    const whole = Math.floor(PCM_CAPACITY / quantum);
    for (let index = 0; index < whole; index += 1) {
      expect(appendSamples(channel, ramp(index * quantum, quantum), quantum, 0)).toBe(APPEND_OPEN);
    }
    expect(appendSamples(channel, ramp(whole * quantum, quantum), quantum, 0)).toBe(APPEND_FULL);
    // Ended as a commit at the last sample that fit: the first is still there.
    expect(snapshotUtterance(channel)).toEqual({
      utterance: id,
      state: UTTERANCE_ENDED,
      written: PCM_CAPACITY,
      endedAt: PCM_CAPACITY,
    });
    const out = new Float32Array(1);
    readSamples(channel, 0, 1, out);
    expect(out[0]).toBe(0);
    expect(appendSamples(channel, ramp(0, quantum), quantum, 0)).toBe(APPEND_CLOSED);
  });

  test('a cancel that lands first stands over a full ring', () => {
    const channel = createPcmChannel();
    openUtterance(channel);
    appendSamples(channel, new Float32Array(PCM_CAPACITY), PCM_CAPACITY, 0);
    cancelUtterance(channel);
    expect(appendSamples(channel, ramp(0, 4), 4, 0)).toBe(APPEND_CLOSED);
    expect(snapshotUtterance(channel).state).toBe(UTTERANCE_CANCELLED);
  });

  test('a reader still on a replaced utterance frees nothing of the new one', () => {
    const channel = createPcmChannel();
    const first = openUtterance(channel);
    const held = retainFrom(channel, retainedAtOpen(first), 1_000);
    expect(held).toBe(1_000);
    openUtterance(channel);
    // The old reader's next step fails against the new utterance's marker.
    expect(retainFrom(channel, held, 50_000)).toBe(held);
    const quantum = 4_000;
    let written = 0;
    while (appendSamples(channel, new Float32Array(quantum), quantum, 0) === APPEND_OPEN) {
      written += quantum;
    }
    expect(written).toBe(PCM_CAPACITY);
    expect(snapshotUtterance(channel).endedAt).toBe(PCM_CAPACITY);
  });

  test('a stop for a cancelled utterance cannot end the one opened after it', () => {
    const channel = createPcmChannel();
    const first = openUtterance(channel);
    cancelUtterance(channel);
    const second = openUtterance(channel);
    appendSamples(channel, ramp(0, 10), 10, 0);
    expect(endUtterance(channel, first)).toBe(false);
    expect(snapshotUtterance(channel)).toMatchObject({
      utterance: second,
      state: UTTERANCE_OPEN,
      endedAt: -1,
    });
    expect(endUtterance(channel, second)).toBe(true);
    expect(snapshotUtterance(channel).state).toBe(UTTERANCE_ENDED);
  });

  test('a parked reader wakes on the next quantum', async () => {
    const channel = createPcmChannel();
    openUtterance(channel);
    const seen = snapshotUtterance(channel);
    let woke = false;
    const waiting = waitForChange(channel, seen).then(() => {
      woke = true;
    });
    await Promise.resolve();
    expect(woke).toBe(false);
    appendSamples(channel, ramp(0, 43), 43, 0);
    await waiting;
    expect(woke).toBe(true);
  });

  test('a reader whose snapshot is stale returns without parking', async () => {
    const channel = createPcmChannel();
    openUtterance(channel);
    const seen = snapshotUtterance(channel);
    appendSamples(channel, ramp(0, 43), 43, 0);
    await waitForChange(channel, seen);
    expect(snapshotUtterance(channel).written).toBe(43);
  });

  test('a cancel and a new utterance both wake a parked reader', async () => {
    const channel = createPcmChannel();
    openUtterance(channel);
    const cancelled = waitForChange(channel, snapshotUtterance(channel));
    cancelUtterance(channel);
    await cancelled;
    const reopened = waitForChange(channel, snapshotUtterance(channel));
    openUtterance(channel);
    await reopened;
    expect(snapshotUtterance(channel).state).toBe(UTTERANCE_OPEN);
  });
});
