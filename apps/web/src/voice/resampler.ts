/**
 * Rational polyphase resampler from the capture rate to Whisper's 16 kHz.
 *
 * Runs on the audio rendering thread, once per 128-frame quantum, so it is
 * allocation-free after construction and writes straight into its caller's
 * destination: the utterance buffer in the whisper module's shared memory.
 *
 * The ratio is reduced to `up / down` (48 kHz is 1/3, 44.1 kHz is 160/441). The
 * prototype is a Kaiser-windowed sinc at `up` times the input rate, cut a little
 * below the lower Nyquist and spanning `ZERO_CROSSINGS` of its own sinc on each
 * side, so its sharpness is the same at every ratio. It is split into `up`
 * phases, and an output sample costs one phase's taps (about 210 at 48 kHz:
 * 3.4 M multiply-adds a second). Equal rates copy. The filter is linear-phase;
 * its constant group delay only shifts the utterance.
 */

export const WHISPER_SAMPLE_RATE = 16_000;
/** Sinc zero crossings each side: > 60 dB stopband, passband flat past 6.5 kHz. */
const ZERO_CROSSINGS = 32;
/** Passband edge as a fraction of the lower Nyquist. Whisper's mel tops out at 8 kHz. */
const CUTOFF_FRACTION = 0.92;
const KAISER_BETA = 8.6;

export interface Resampler {
  readonly inputRate: number;
  /** Output samples a block of `inputFrames` can produce, at most. */
  maxOutput(inputFrames: number): number;
  /**
   * Resample `input` into `out` from `outOffset`, writing at most `outLimit -
   * outOffset` samples. Returns how many it wrote. Input that does not fit is
   * consumed and dropped: the destination is a finite utterance buffer, and a
   * full one has already been reported by its owner.
   */
  process(input: Float32Array, out: Float32Array, outOffset: number, outLimit: number): number;
  /** Forget the filter history, for the start of a new utterance. */
  reset(): void;
}

export function createResampler(inputRate: number, outputRate = WHISPER_SAMPLE_RATE): Resampler {
  if (!Number.isInteger(inputRate) || inputRate <= 0) {
    throw new Error(`Unsupported capture rate: ${inputRate}`);
  }
  const divisor = gcd(inputRate, outputRate);
  const up = outputRate / divisor;
  const down = inputRate / divisor;
  if (up === down) return createCopyResampler(inputRate);

  const taps = Math.ceil((2 * ZERO_CROSSINGS * Math.max(up, down)) / (CUTOFF_FRACTION * up));
  const coefficients = polyphaseCoefficients(up, down, taps);
  const history = taps - 1;
  // Grows only if a caller hands over a block larger than any before it; the
  // audio thread's blocks are a fixed 128 frames, so it is sized once.
  let buffer = new Float32Array(history + 128);
  // Next output's position in the upsampled domain, measured from buffer[0].
  let position = history * up;

  function reset(): void {
    buffer.fill(0);
    position = history * up;
  }

  return {
    inputRate,
    maxOutput: (inputFrames) => Math.ceil((inputFrames * up) / down) + 1,
    reset,
    process(input, out, outOffset, outLimit) {
      const length = input.length;
      if (buffer.length < history + length) {
        const grown = new Float32Array(history + length);
        grown.set(buffer.subarray(0, history));
        buffer = grown;
      }
      buffer.set(input, history);
      const end = history + length;
      let written = outOffset;
      let pos = position;
      for (;;) {
        const base = Math.floor(pos / up);
        if (base >= end) break;
        if (written < outLimit) {
          const phaseOffset = (pos - base * up) * taps;
          let sum = 0;
          for (let tap = 0; tap < taps; tap += 1) {
            sum += (coefficients[phaseOffset + tap] ?? 0) * (buffer[base - tap] ?? 0);
          }
          out[written] = sum;
          written += 1;
        }
        pos += down;
      }
      position = pos - length * up;
      buffer.copyWithin(0, length, end);
      return written - outOffset;
    },
  };
}

function createCopyResampler(inputRate: number): Resampler {
  return {
    inputRate,
    maxOutput: (inputFrames) => inputFrames,
    reset() {},
    process(input, out, outOffset, outLimit) {
      const count = Math.min(input.length, Math.max(0, outLimit - outOffset));
      out.set(count === input.length ? input : input.subarray(0, count), outOffset);
      return count;
    },
  };
}

/**
 * Phase-major coefficients: `[phase * taps + tap] = h[phase + tap * up] * up`,
 * so one output reads one contiguous run. Normalised so the DC gain is one.
 */
function polyphaseCoefficients(up: number, down: number, taps: number): Float32Array {
  const length = up * taps;
  const cutoff = (CUTOFF_FRACTION * 0.5) / Math.max(up, down);
  const centre = (length - 1) / 2;
  const prototype = new Float64Array(length);
  const besselBeta = besselI0(KAISER_BETA);
  let sum = 0;
  for (let index = 0; index < length; index += 1) {
    const offset = index - centre;
    const ratio = (2 * offset) / (length - 1);
    const window = besselI0(KAISER_BETA * Math.sqrt(Math.max(0, 1 - ratio * ratio))) / besselBeta;
    const value = 2 * cutoff * sinc(2 * cutoff * offset) * window;
    prototype[index] = value;
    sum += value;
  }
  const scale = up / sum;
  const coefficients = new Float32Array(length);
  for (let phase = 0; phase < up; phase += 1) {
    for (let tap = 0; tap < taps; tap += 1) {
      coefficients[phase * taps + tap] = (prototype[phase + tap * up] ?? 0) * scale;
    }
  }
  return coefficients;
}

function sinc(x: number): number {
  if (x === 0) return 1;
  const angle = Math.PI * x;
  return Math.sin(angle) / angle;
}

function besselI0(x: number): number {
  let term = 1;
  let sum = 1;
  const quarterSquare = (x * x) / 4;
  for (let k = 1; k < 64; k += 1) {
    term *= quarterSquare / (k * k);
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}

function gcd(a: number, b: number): number {
  let x = a;
  let y = b;
  while (y !== 0) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x;
}
