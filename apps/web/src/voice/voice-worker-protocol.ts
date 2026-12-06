/**
 * Messages between the main thread and the voice worker. Audio never crosses
 * here: it is in the shared PCM channel, and text leaves only as these events.
 */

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
      /** Compiled by the main thread: this realm cannot fetch it. */
      readonly module: WebAssembly.Module;
      readonly settings: VoiceWorkerSettings;
    }
  /** Every utterance's prompt, sent as it opens; no decode runs before it arrives. */
  | { readonly kind: 'prompt'; readonly utterance: number; readonly prompt: string };

export type VoiceWorkerToMain =
  /** The model is resident and warm. */
  | { readonly kind: 'ready' }
  | { readonly kind: 'partial'; readonly utterance: number; readonly text: string }
  | { readonly kind: 'final'; readonly utterance: number; readonly text: string }
  | { readonly kind: 'failed'; readonly reason: 'model' | 'decode' };
