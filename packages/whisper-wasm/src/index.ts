/**
 * The voice worker's handle on whisper.cpp, compiled with Emscripten (SIMD,
 * pthreads) from `src/shim.c` into `pkg/whisper-wasm.js` + `.wasm`.
 *
 * The worker never fetches anything: its realm is served `connect-src 'none'`.
 * The main thread compiles the module and hands it over, `instantiateWasm`
 * instantiates that module, and Emscripten passes the same module on to every
 * pthread it starts. The model streams in from an OPFS sync access handle.
 */

/** The subset of the Emscripten module this package calls. */
export interface WhisperModule {
  HEAPU8: Uint8Array;
  HEAPF32: Float32Array;
  _malloc(size: number): number;
  _free(pointer: number): void;
  _merkur_whisper_load(useGpu: number, flashAttn: number): number;
  _merkur_whisper_load_vad(): number;
  _merkur_whisper_vad_chunk(): number;
  _merkur_whisper_vad_reset(): void;
  _merkur_whisper_vad_feed(samples: number, last: number): number;
  _merkur_whisper_vad_run_start(): number;
  _merkur_whisper_pcm(samples: number): number;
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
  stringToUTF8(text: string, pointer: number, maxBytes: number): void;
  lengthBytesUTF8(text: string): number;
  UTF8ToString(pointer: number): string;
}

/** What the shim's EM_JS hooks call back into. */
export interface WhisperHooks {
  merkurReadModel(pointer: number, size: number): number;
  merkurModelEof(): boolean;
  merkurShouldAbort(): boolean;
}

export type WhisperFactory = (
  options: WhisperHooks & {
    /** Pthreads Emscripten pre-spawns at instantiation (`PTHREAD_POOL_SIZE`). */
    merkurThreads: number;
    instantiateWasm(
      imports: WebAssembly.Imports,
      success: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
    ): object;
    print(text: string): void;
    printErr(text: string): void;
  },
) => Promise<WhisperModule>;

export interface ModelSource {
  /** Total bytes. */
  readonly size: number;
  /** Fill `into` from byte `at`; returns the bytes read. */
  read(into: Uint8Array, at: number): number;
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

export interface WhisperRuntime {
  /** Stream the model in. Throws when whisper rejects it. */
  load(source: ModelSource, options: { readonly useGpu: boolean }): void;
  /** Stream the Silero VAD model in. Throws when whisper rejects it. */
  loadVad(source: ModelSource): void;
  /** Silero's chunk: every `feedSpeech` but an utterance's last takes whole chunks. */
  readonly speechChunk: number;
  /** Start detecting speech in a new utterance. */
  resetSpeech(): void;
  /**
   * Run Silero over the first `samples` of the PCM buffer, the utterance's
   * audio after what it was fed before; `last` for its end, which may be a
   * partial chunk. Returns where the first speech segment starts, in samples
   * since `resetSpeech`, or -1 while none has: whisper.cpp's segment rules at
   * its defaults, applied to the utterance so far.
   */
  feedSpeech(samples: number, last: boolean): number;
  /** Where the run of speech being heard started, -1 outside one. */
  speechRunStart(): number;
  /** The PCM buffer the next decode reads, holding at least `samples`. */
  pcm(samples: number): Float32Array;
  transcribe(options: TranscribeOptions, shouldAbort: () => boolean): TranscribeResult;
  free(): void;
}

export class WhisperError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'WhisperError';
  }
}

export async function createWhisperRuntime(
  factory: WhisperFactory,
  compiled: WebAssembly.Module,
  threads: number,
  log: (line: string) => void,
): Promise<WhisperRuntime> {
  let source: ModelSource | null = null;
  let offset = 0;
  let abortCheck: () => boolean = () => false;

  // Emscripten's `instantiateWasm` contract has a success callback and no
  // failure one: a refused instantiation would leave the factory pending
  // forever. The refusal settles this race instead.
  let refuseInstance: () => void = () => {};
  const refused = new Promise<never>((_, reject) => {
    refuseInstance = () => reject(new WhisperError('WebAssembly refused the module', -5));
  });
  const created = factory({
    merkurThreads: threads,
    instantiateWasm(imports, success) {
      WebAssembly.instantiate(compiled, imports).then(
        (instance) => success(instance, compiled),
        () => refuseInstance(),
      );
      return {};
    },
    merkurReadModel(pointer, size) {
      if (source === null) return 0;
      const read = source.read(module.HEAPU8.subarray(pointer, pointer + size), offset);
      offset += read;
      return read;
    },
    merkurModelEof() {
      return source === null || offset >= source.size;
    },
    merkurShouldAbort() {
      return abortCheck();
    },
    print: log,
    printErr: log,
  });
  const module = await Promise.race([created, refused]);

  function streamIn(nextSource: ModelSource, load: () => number, what: string): void {
    source = nextSource;
    offset = 0;
    try {
      const status = load();
      if (status !== 0) throw new WhisperError(`whisper rejected the ${what}`, status);
    } finally {
      source = null;
    }
  }

  return {
    load(nextSource, options) {
      streamIn(nextSource, () => module._merkur_whisper_load(options.useGpu ? 1 : 0, 1), 'model');
    },
    loadVad(nextSource) {
      streamIn(nextSource, () => module._merkur_whisper_load_vad(), 'VAD model');
    },
    speechChunk: module._merkur_whisper_vad_chunk(),
    resetSpeech() {
      module._merkur_whisper_vad_reset();
    },
    feedSpeech(samples, last) {
      const onset = module._merkur_whisper_vad_feed(samples, last ? 1 : 0);
      if (onset < -1) throw new WhisperError('the VAD failed', onset);
      return onset;
    },
    speechRunStart() {
      return module._merkur_whisper_vad_run_start();
    },
    pcm(samples) {
      const pointer = module._merkur_whisper_pcm(samples);
      if (pointer === 0) throw new WhisperError('out of memory for the utterance', -3);
      return module.HEAPF32.subarray(pointer >> 2, (pointer >> 2) + samples);
    },
    transcribe(options, shouldAbort) {
      const promptBytes = module.lengthBytesUTF8(options.prompt) + 1;
      const prompt = module._malloc(promptBytes);
      module.stringToUTF8(options.prompt, prompt, promptBytes);
      abortCheck = shouldAbort;
      try {
        const status = module._merkur_whisper_transcribe(
          options.samples,
          options.threads,
          options.partial ? 1 : 0,
          options.segmented ? 1 : 0,
          options.beamSize,
          prompt,
        );
        if (status === 1) return { kind: 'aborted' };
        if (status !== 0) throw new WhisperError('whisper failed to decode', status);
        const segments: TranscribedSegment[] = [];
        if (options.segmented) {
          const count = module._merkur_whisper_segments();
          for (let index = 0; index < count; index += 1) {
            const endSample = module._merkur_whisper_segment_end(index);
            if (endSample < 0) throw new WhisperError('whisper lost a segment', endSample);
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
        module._free(prompt);
      }
    },
    free() {
      module._merkur_whisper_free();
    },
  };
}
