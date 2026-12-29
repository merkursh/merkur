import type { VoiceTier } from '@merkur/whisper-wasm/model';

/**
 * Messages between the main thread and the voice worker. Audio never crosses
 * here: it is in the shared PCM channel, and text leaves only as these events.
 */

/** A partial hypothesis, split by how settled each part is. */
export interface PartialTranscript {
  /** Final text: never decoded again, and inserted as soon as the user commits. */
  readonly fixed: string;
  /** Words after the fixed text that the last two passes agreed on, or that a pass in a pause heard. */
  readonly agreed: string;
  /** The rest of the latest pass, still free to change. */
  readonly tentative: string;
}

export interface VoiceWorkerSettings {
  /** Threads for partials; one fewer than the final, so a core stays free for the terminal. */
  readonly partialThreads: number;
  readonly finalThreads: number;
  readonly finalBeamSize: number;
}

export type MainToVoiceWorker =
  | {
      readonly kind: 'init';
      readonly channel: SharedArrayBuffer;
      /** The installed tier, whose recogniser this worker loads. */
      readonly tier: VoiceTier;
      /** The tier's module, compiled by the main thread: this realm cannot fetch it. */
      readonly module: WebAssembly.Module;
      readonly settings: VoiceWorkerSettings;
    }
  /** Every utterance's prompt, sent as it opens; no decode runs before it arrives. */
  | { readonly kind: 'prompt'; readonly utterance: number; readonly prompt: string };

export type VoiceWorkerToMain =
  /** The model is resident and warm. */
  | { readonly kind: 'ready' }
  | {
      readonly kind: 'partial';
      readonly utterance: number;
      readonly transcript: PartialTranscript;
    }
  /** The transcript is `fixed + tail`; `fixed` extends every partial's (`DecoderSink`). */
  | {
      readonly kind: 'final';
      readonly utterance: number;
      readonly fixed: string;
      readonly tail: string;
    }
  | { readonly kind: 'failed'; readonly reason: 'model' | 'gpu' | 'decode' };
