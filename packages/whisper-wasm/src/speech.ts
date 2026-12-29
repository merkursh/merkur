/**
 * What the voice worker's two modules share (`src/speech.c`): how one is
 * instantiated, how a model streams into it, and Silero VAD over the PCM buffer.
 *
 * The worker never fetches anything: its realm is served `connect-src 'none'`.
 * The main thread compiles a module and hands it over, `instantiateWasm`
 * instantiates that module, and Emscripten passes the same module on to every
 * pthread it starts. A model streams in from an OPFS sync access handle.
 */

/** The part of an Emscripten module both runtimes call. */
export interface SpeechModule {
  HEAPU8: Uint8Array;
  HEAPF32: Float32Array;
  _malloc(size: number): number;
  _free(pointer: number): void;
  _merkur_vad_load(): number;
  _merkur_vad_chunk(): number;
  _merkur_vad_reset(): void;
  _merkur_vad_feed(samples: number, last: number): number;
  _merkur_vad_run_start(): number;
  _merkur_vad_speech_end(): number;
  _merkur_pcm(samples: number): number;
  stringToUTF8(text: string, pointer: number, maxBytes: number): void;
  lengthBytesUTF8(text: string): number;
  UTF8ToString(pointer: number): string;
}

/** What the C side's EM_JS hooks call back into. */
export interface SpeechHooks {
  merkurReadModel(pointer: number, size: number): number;
  merkurModelEof(): boolean;
  merkurShouldAbort(): boolean;
}

/** An Emscripten build output's default export. */
export type ModuleFactory<Module extends SpeechModule> = (
  options: SpeechHooks & {
    /** Pthreads Emscripten pre-spawns at instantiation (`PTHREAD_POOL_SIZE`). */
    merkurThreads: number;
    instantiateWasm(
      imports: WebAssembly.Imports,
      success: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
    ): object;
    print(text: string): void;
    printErr(text: string): void;
  },
) => Promise<Module>;

export interface ModelSource {
  /** Total bytes. */
  readonly size: number;
  /** Fill `into` from byte `at`; returns the bytes read. */
  read(into: Uint8Array, at: number): number;
}

/** Whether, and where, an utterance holds speech: Silero VAD over the PCM buffer. */
export interface SpeechGate {
  /** Stream the Silero VAD model in. Throws when whisper.cpp rejects it. */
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
   * its defaults, applied to the utterance so far. Safe inside a `shouldAbort`:
   * a decode reads the PCM buffer only before its first check.
   */
  feedSpeech(samples: number, last: boolean): number;
  /** Where the run of speech being heard started, -1 outside one. */
  speechRunStart(): number;
  /**
   * Where the speech stopped, in samples since `resetSpeech`; -1 while a run is
   * being heard and before the first. Speech after a pause always changes it.
   */
  speechEnd(): number;
  /** The PCM buffer the next call reads, holding at least `samples`. */
  pcm(samples: number): Float32Array;
}

export class VoiceModuleError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'VoiceModuleError';
  }
}

export interface SpeechRuntime<Module extends SpeechModule> {
  readonly module: Module;
  readonly gate: SpeechGate;
  /** Runs `load`, whose reads of the model come from `source`; throws on its refusal. */
  loading(source: ModelSource, load: () => number, what: string): void;
  /** Passes `text` to `call` as a C string that lives for that call alone. */
  withText<T>(text: string, call: (pointer: number) => T): T;
}

export async function createSpeechRuntime<Module extends SpeechModule>(
  factory: ModuleFactory<Module>,
  compiled: WebAssembly.Module,
  threads: number,
  shouldAbort: () => boolean,
): Promise<SpeechRuntime<Module>> {
  let source: ModelSource | null = null;
  let offset = 0;

  // Emscripten's `instantiateWasm` contract has a success callback and no
  // failure one: a refused instantiation would leave the factory pending
  // forever. The refusal settles this race instead.
  let refuseInstance: () => void = () => {};
  const refused = new Promise<never>((_, reject) => {
    refuseInstance = () => reject(new VoiceModuleError('WebAssembly refused the module', -5));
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
    merkurShouldAbort: shouldAbort,
    print() {},
    printErr() {},
  });
  const module = await Promise.race([created, refused]);

  function loading(nextSource: ModelSource, load: () => number, what: string): void {
    source = nextSource;
    offset = 0;
    try {
      const status = load();
      if (status !== 0) throw new VoiceModuleError(`the module rejected the ${what}`, status);
    } finally {
      source = null;
    }
  }

  return {
    module,
    loading,
    withText(text, call) {
      const bytes = module.lengthBytesUTF8(text) + 1;
      const pointer = module._malloc(bytes);
      if (pointer === 0) throw new VoiceModuleError('out of memory for a text', -3);
      try {
        module.stringToUTF8(text, pointer, bytes);
        return call(pointer);
      } finally {
        module._free(pointer);
      }
    },
    gate: {
      loadVad(nextSource) {
        loading(nextSource, module._merkur_vad_load, 'VAD model');
      },
      speechChunk: module._merkur_vad_chunk(),
      resetSpeech() {
        module._merkur_vad_reset();
      },
      feedSpeech(samples, last) {
        const onset = module._merkur_vad_feed(samples, last ? 1 : 0);
        if (onset < -1) throw new VoiceModuleError('the VAD failed', onset);
        return onset;
      },
      speechRunStart() {
        return module._merkur_vad_run_start();
      },
      speechEnd() {
        return module._merkur_vad_speech_end();
      },
      pcm(samples) {
        const pointer = module._merkur_pcm(samples);
        if (pointer === 0) throw new VoiceModuleError('out of memory for the utterance', -3);
        return module.HEAPF32.subarray(pointer >> 2, (pointer >> 2) + samples);
      },
    },
  };
}
