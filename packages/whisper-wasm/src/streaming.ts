/**
 * The voice worker's handle on the streaming recogniser (`src/nemotron.cpp`),
 * compiled with Emscripten and pthreads into `pkg/streaming-wasm.js` + `.wasm`
 * and, for relaxed SIMD, `pkg/streaming-relaxed-wasm.js` + `.wasm`: the same
 * transcripts, sooner. Each sample is encoded once, as it arrives; the module's
 * realm and its speech gate are `speech.ts`.
 */

import {
  createSpeechRuntime,
  type ModelSource,
  type ModuleFactory,
  type SpeechGate,
  type SpeechModule,
  VoiceModuleError,
} from './speech';

export interface StreamingModule extends SpeechModule {
  _merkur_stream_load(threads: number): number;
  _merkur_stream_rehearse(threads: number): number;
  _merkur_stream_step(): number;
  _merkur_stream_reset(words: number, command: number): void;
  _merkur_stream_feed(samples: number, threads: number): number;
  _merkur_stream_heard(end: number): number;
  _merkur_stream_finish(end: number, threads: number): number;
  _merkur_stream_text(): number;
  _merkur_stream_fixed_text(): number;
  _merkur_stream_free(): void;
}

export interface StreamingRuntime extends SpeechGate {
  /** Stream the model in. Throws when the module rejects it. */
  load(source: ModelSource): void;
  /**
   * Stand in for the model without its file: audio is heard at the model's own
   * cost, and the text means nothing. Throws when the device has no room for it.
   */
  rehearse(): void;
  /** The samples of one chunk: feeding this many runs the encoder about once. */
  step(): number;
  /**
   * Start an utterance steered by `words`, the screen's, written as a sentence
   * or, with `command`, as a shell's line.
   */
  open(words: string, command: boolean): void;
  /**
   * Hear the first `samples` of the PCM buffer, the utterance's next audio.
   * Returns whether the text may have changed.
   */
  feed(samples: number, threads: number): boolean;
  /** Whether the text already holds everything said up to the utterance's sample `end`. */
  heard(end: number): boolean;
  /** End the utterance, whose speech ended by sample `end`; the text is final. */
  finish(end: number, threads: number): void;
  text(): string;
  /** The start of `text` that no later audio can change; it only grows. */
  fixedText(): string;
  free(): void;
}

/**
 * Whether this browser has WebAssembly's relaxed SIMD, whose dot product is most
 * of the recogniser's work, and so which of the two builds it runs. A module of
 * one function, `i32x4.relaxed_dot_i8x16_i7x16_add_s` over three constants.
 */
export function hasRelaxedSimd(): boolean {
  // biome-ignore format: a line per section
  return WebAssembly.validate(new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 4, 1, 96, 0, 0,
    3, 2, 1, 0,
    10, 20, 1, 18, 0,
    65, 0, 253, 15, 65, 0, 253, 15, 65, 0, 253, 15,
    253, 147, 2, 26, 11,
  ]));
}

export async function createStreamingRuntime(
  factory: ModuleFactory<StreamingModule>,
  compiled: WebAssembly.Module,
  threads: number,
): Promise<StreamingRuntime> {
  const speech = await createSpeechRuntime(factory, compiled, threads, () => false);
  const { module } = speech;

  function check(status: number, what: string): number {
    if (status < 0) throw new VoiceModuleError(`the recogniser failed to ${what}`, status);
    return status;
  }

  return {
    ...speech.gate,
    load(source) {
      speech.loading(source, () => module._merkur_stream_load(threads), 'model');
    },
    rehearse() {
      check(module._merkur_stream_rehearse(threads), 'rehearse');
    },
    step: () => check(module._merkur_stream_step(), 'load'),
    open(words, command) {
      speech.withText(words, (pointer) => module._merkur_stream_reset(pointer, command ? 1 : 0));
    },
    feed: (samples, count) => check(module._merkur_stream_feed(samples, count), 'decode') > 0,
    heard: (end) => module._merkur_stream_heard(end) === 1,
    finish(end, count) {
      check(module._merkur_stream_finish(end, count), 'finish');
    },
    text: () => module.UTF8ToString(module._merkur_stream_text()),
    fixedText: () => module.UTF8ToString(module._merkur_stream_fixed_text()),
    free() {
      module._merkur_stream_free();
    },
  };
}
