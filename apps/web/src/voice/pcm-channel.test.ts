import { describe, expect, test } from 'bun:test';
import {
  appendSamples,
  cancelUtterance,
  createPcmChannel,
  endUtterance,
  openUtterance,
  PCM_CAPACITY,
  pcmChannelFrom,
  readSamples,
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
    expect(appendSamples(channel, ramp(0, 4), 4, 0.5)).toBe(false);
    expect(snapshotUtterance(channel).written).toBe(0);
  });

  test('samples, level and the exact end cross realms through one buffer', () => {
    const producer = createPcmChannel();
    const reader = pcmChannelFrom(producer.buffer);
    const id = openUtterance(producer);
    expect(appendSamples(producer, ramp(0, 43), 43, 0.5)).toBe(true);
    expect(appendSamples(producer, ramp(43, 43), 40, 0.25)).toBe(true);
    endUtterance(producer);
    // Ended means closed: a quantum that arrives after the stop is not appended.
    expect(appendSamples(producer, ramp(0, 8), 8, 1)).toBe(false);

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
    openUtterance(channel);
    const chunk = 4_000;
    for (let start = 0; start < PCM_CAPACITY + 2 * chunk; start += chunk) {
      appendSamples(channel, ramp(start, chunk), chunk, 0);
    }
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
    expect(appendSamples(channel, ramp(0, 4), 4, 0)).toBe(false);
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
