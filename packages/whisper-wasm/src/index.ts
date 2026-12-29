/**
 * The voice worker's handle on whisper.cpp, compiled with Emscripten (SIMD,
 * pthreads) from `src/shim.c` into `pkg/whisper-wasm.js` + `.wasm`. The module's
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

export interface WhisperModule extends SpeechModule {
  _merkur_whisper_load(): number;
  _merkur_whisper_transcribe(
    samples: number,
    threads: number,
    partial: number,
    segmented: number,
    beamSize: number,
    prompt: number,
  ): number;
  _merkur_whisper_text(): number;
  _merkur_whisper_segments(): number;
  _merkur_whisper_segment_text(index: number): number;
  _merkur_whisper_segment_end(index: number): number;
  _merkur_whisper_free(): void;
}

export interface TranscribeOptions {
  readonly samples: number;
  readonly threads: number;
  /** The streaming profile: greedy, a single segment. */
  readonly partial: boolean;
  /** Keep segment timestamps, to slide a window longer than Whisper's 30 s. */
  readonly segmented: boolean;
  readonly beamSize: number;
  readonly prompt: string;
}

export interface TranscribedSegment {
  readonly text: string;
  /** End of the segment, in samples from the start of the decoded window. */
  readonly endSample: number;
}

export type TranscribeResult =
  | {
      readonly kind: 'text';
      readonly text: string;
      /** Present for a segmented decode only. */
      readonly segments: readonly TranscribedSegment[];
    }
  | { readonly kind: 'aborted' };

export interface WhisperRuntime extends SpeechGate {
  /** Stream the model in. Throws when whisper.cpp rejects it. */
  load(source: ModelSource): void;
  /** `shouldAbort`, once true, stays true: it is asked again after the decode has stopped. */
  transcribe(options: TranscribeOptions, shouldAbort: () => boolean): TranscribeResult;
  free(): void;
}

export async function createWhisperRuntime(
  factory: ModuleFactory<WhisperModule>,
  compiled: WebAssembly.Module,
  threads: number,
): Promise<WhisperRuntime> {
  let abortCheck: () => boolean = () => false;
  const speech = await createSpeechRuntime(factory, compiled, threads, () => abortCheck());
  const { module } = speech;

  return {
    ...speech.gate,
    load(source) {
      speech.loading(source, module._merkur_whisper_load, 'model');
    },
    transcribe(options, shouldAbort) {
      abortCheck = shouldAbort;
      try {
        const status = speech.withText(options.prompt, (prompt) =>
          module._merkur_whisper_transcribe(
            options.samples,
            options.threads,
            options.partial ? 1 : 0,
            options.segmented ? 1 : 0,
            options.beamSize,
            prompt,
          ),
        );
        if (status === 1) return { kind: 'aborted' };
        if (status !== 0) throw new VoiceModuleError('whisper failed to decode', status);
        const segments: TranscribedSegment[] = [];
        if (options.segmented) {
          const count = module._merkur_whisper_segments();
          for (let index = 0; index < count; index += 1) {
            const endSample = module._merkur_whisper_segment_end(index);
            if (endSample < 0) throw new VoiceModuleError('whisper lost a segment', endSample);
            segments.push({
              text: module.UTF8ToString(module._merkur_whisper_segment_text(index)),
              endSample,
            });
          }
        }
        return {
          kind: 'text',
          text: module.UTF8ToString(module._merkur_whisper_text()),
          segments,
        };
      } finally {
        abortCheck = () => false;
      }
    },
    free() {
      module._merkur_whisper_free();
    },
  };
}
