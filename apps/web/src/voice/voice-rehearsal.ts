/**
 * Whether this device runs the streaming recogniser as fast as it is spoken to,
 * found by running it: the module with blank weights of the model's shapes does
 * the model's work without its file. A chunk is computed before the next one has
 * been said, or the text falls behind the speaker.
 */

import type { StreamingRuntime } from '@merkur/whisper-wasm/streaming';
import { WHISPER_SAMPLE_RATE } from './resampler';

/**
 * Chunks the answer is the majority of. The browser is still compiling the
 * module's hottest loops during the first ones, which then run slower than any
 * later chunk does, so a few slow ones must not decide.
 */
export const REHEARSED_CHUNKS = 9;

export type RehearsalRuntime = Pick<StreamingRuntime, 'step' | 'open' | 'pcm' | 'feed'>;

/**
 * Hears silence a chunk at a time on `threads`, those partials have while the
 * user speaks. Ends as soon as the majority is settled; `now` is in ms.
 */
export function keepsUpWithSpeech(
  runtime: RehearsalRuntime,
  threads: number,
  now: () => number,
): boolean {
  const step = runtime.step();
  const spokenMs = (step * 1000) / WHISPER_SAMPLE_RATE;
  const majority = Math.floor(REHEARSED_CHUNKS / 2) + 1;
  runtime.open('', false);
  runtime.pcm(step).fill(0);
  let inTime = 0;
  let late = 0;
  while (inTime < majority && late < majority) {
    const startedAt = now();
    // The first step only fills the encoder's window.
    if (!runtime.feed(step, threads)) continue;
    if (now() - startedAt < spokenMs) inTime += 1;
    else late += 1;
  }
  return inTime === majority;
}
