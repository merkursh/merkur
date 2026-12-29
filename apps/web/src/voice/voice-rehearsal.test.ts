import { describe, expect, test } from 'bun:test';
import { keepsUpWithSpeech, REHEARSED_CHUNKS, type RehearsalRuntime } from './voice-rehearsal';

/** 560 ms of 16 kHz audio, the recogniser's own chunk. */
const STEP = 8960;

/** A recogniser whose chunks take `costs` in turn, the last one's from then on. */
function rehearse(costs: readonly number[]) {
  let clock = 0;
  let fed = 0;
  const threadsUsed = new Set<number>();
  const runtime: RehearsalRuntime = {
    step: () => STEP,
    open: () => {},
    pcm: (samples) => new Float32Array(samples),
    feed(samples, threads) {
      expect(samples).toBe(STEP);
      threadsUsed.add(threads);
      fed += 1;
      // As the module: the first step completes no chunk.
      if (fed === 1) return false;
      clock += costs[Math.min(fed - 2, costs.length - 1)] ?? 0;
      return true;
    },
  };
  const keepsUp = keepsUpWithSpeech(runtime, 2, () => clock);
  return { keepsUp, chunks: fed - 1, threads: [...threadsUsed] };
}

describe('the streaming recogniser, rehearsed', () => {
  test('keeps up when a chunk takes less time than it lasts', () => {
    expect(rehearse([559])).toEqual({ keepsUp: true, chunks: 5, threads: [2] });
  });

  test('falls behind when a chunk takes as long as it lasts', () => {
    expect(rehearse([560])).toEqual({ keepsUp: false, chunks: 5, threads: [2] });
  });

  test('is not decided by the chunks heard while the module still compiles', () => {
    const { keepsUp, chunks } = rehearse([2000, 1500, 900, 600, 300]);
    expect(keepsUp).toBe(true);
    expect(chunks).toBe(REHEARSED_CHUNKS);
  });

  test('is not decided by a few quick chunks either', () => {
    expect(rehearse([400, 400, 400, 400, 700]).keepsUp).toBe(false);
  });
});
