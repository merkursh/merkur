import type { VoiceTier } from '@merkur/whisper-wasm/model';
import type { DictationMode } from './voice-text';

/**
 * Messages between the main thread and the voice worker. Audio never crosses
 * here: it is in the shared PCM channel, and text leaves only as these events.
 */

/** A partial hypothesis, split by how settled each part is. */
export interface PartialTranscript {
  /** Final text: never decoded again, and inserted as soon as the user commits. */
  readonly fixed: string;
  /**
   * Words after the fixed text that two passes agreed on, or that are the
   * utterance's end unless the user goes on: what a commit in this pause inserts.
   */
  readonly agreed: string;
  /** The rest, still free to change. */
  readonly tentative: string;
}

export interface VoiceWorkerSettings {
  /** Threads for partials; one fewer than the final, so a core stays free for the terminal. */
  readonly partialThreads: number;
  readonly finalThreads: number;
  readonly finalBeamSize: number;
}

/** What an utterance is decoded with, read when it opens. */
export interface UtteranceContext {
  readonly mode: DictationMode;
  /** The visible screen's distinct words (`screenVocabulary`). */
  readonly vocabulary: string;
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
  /** Every utterance's context, sent as it opens; no decode runs before it arrives. */
  | { readonly kind: 'context'; readonly utterance: number; readonly context: UtteranceContext };

/**
 * The one message of a worker started to find out whether this device keeps up
 * with speech on the streaming recogniser, whose module this is. No model, audio
 * or text is involved.
 */
export interface RehearseCommand {
  readonly kind: 'rehearse';
  readonly module: WebAssembly.Module;
  readonly settings: VoiceWorkerSettings;
}

/** Its one answer; `failed` says nothing about the device's speed. */
export type RehearsalResult =
  { readonly kind: 'rehearsed'; readonly keepsUp: boolean } | { readonly kind: 'failed' };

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
  | { readonly kind: 'failed'; readonly reason: 'model' | 'decode' };
