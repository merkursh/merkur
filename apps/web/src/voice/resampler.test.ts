import { describe, expect, test } from 'bun:test';
import { createResampler, WHISPER_SAMPLE_RATE } from './resampler';

const QUANTUM = 128;

function tone(rate: number, hz: number, seconds: number): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds));
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Math.sin((2 * Math.PI * hz * index) / rate);
  }
  return out;
}

/** Feed `input` in audio-thread quanta, as the worklet does. */
function resampleAll(rate: number, input: Float32Array): Float32Array {
  const resampler = createResampler(rate);
  const out = new Float32Array(resampler.maxOutput(input.length) + QUANTUM);
  let written = 0;
  for (let offset = 0; offset < input.length; offset += QUANTUM) {
    written += resampler.process(
      input.subarray(offset, Math.min(input.length, offset + QUANTUM)),
      out,
      written,
      out.length,
    );
  }
  return out.subarray(0, written);
}

/** RMS over the middle of a signal, away from the filter's start-up transient. */
function steadyRms(signal: Float32Array): number {
  const from = Math.floor(signal.length * 0.25);
  const to = Math.floor(signal.length * 0.75);
  let sum = 0;
  for (let index = from; index < to; index += 1) sum += (signal[index] ?? 0) ** 2;
  return Math.sqrt(sum / (to - from));
}

describe('createResampler', () => {
  for (const rate of [48_000, 44_100, 24_000, 32_000, 96_000]) {
    test(`${rate} Hz produces 16 kHz at the exact ratio`, () => {
      const input = tone(rate, 440, 1);
      const out = resampleAll(rate, input);
      const expected = (input.length * WHISPER_SAMPLE_RATE) / rate;
      expect(Math.abs(out.length - expected)).toBeLessThanOrEqual(1);
    });

    test(`${rate} Hz passes speech-band tones at unity gain`, () => {
      for (const hz of [200, 1_000, 3_000, 6_500]) {
        const rms = steadyRms(resampleAll(rate, tone(rate, hz, 0.5)));
        expect(Math.abs(rms - Math.SQRT1_2)).toBeLessThan(0.01);
      }
    });

    test(`${rate} Hz rejects what would alias above 8 kHz`, () => {
      const alias = Math.min(rate / 2 - 500, 12_000);
      const rms = steadyRms(resampleAll(rate, tone(rate, alias, 0.5)));
      // Below -60 dB relative to the full-scale sine's RMS.
      expect(20 * Math.log10(rms / Math.SQRT1_2)).toBeLessThan(-60);
    });
  }

  test('16 kHz capture is copied unchanged', () => {
    const input = tone(16_000, 1_000, 0.1);
    expect(resampleAll(16_000, input)).toEqual(input);
  });

  test('block boundaries do not change the output', () => {
    const input = tone(44_100, 1_234, 0.25);
    const whole = createResampler(44_100);
    const once = new Float32Array(whole.maxOutput(input.length));
    const count = whole.process(input, once, 0, once.length);
    expect(resampleAll(44_100, input)).toEqual(once.subarray(0, count));
  });

  test('a full destination drops the excess and never writes past the limit', () => {
    const resampler = createResampler(48_000);
    const out = new Float32Array(64).fill(7);
    const written = resampler.process(tone(48_000, 500, 0.01), out, 10, 20);
    expect(written).toBe(10);
    expect(out[9]).toBe(7);
    expect(out[20]).toBe(7);
  });

  test('reset forgets the previous utterance', () => {
    const resampler = createResampler(48_000);
    const scratch = new Float32Array(256);
    resampler.process(tone(48_000, 900, 0.01), scratch, 0, scratch.length);
    resampler.reset();
    const silent = new Float32Array(QUANTUM);
    const count = resampler.process(silent, scratch, 0, scratch.length);
    expect(scratch.subarray(0, count).every((sample) => sample === 0)).toBe(true);
  });

  test('rejects a non-integer capture rate', () => {
    expect(() => createResampler(44_100.5)).toThrow();
  });
});
