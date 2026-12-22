/** Messages between the main thread and the voice model download worker. */

import type { VoiceTier } from '@merkur/whisper-wasm/model';

/**
 * The Web Lock over the model files in OPFS, always held exclusively: by the
 * voice worker while it reads them, and by an install or a removal. OPFS
 * refuses to open, remove or rewrite a file an open sync access handle holds,
 * and a load must never read a file an install is rewriting.
 */
export const VOICE_MODEL_LOCK = 'merkur-voice-models';

export type MainToModelWorker =
  | { readonly kind: 'status' }
  /** Install one tier's set; the set installed before stays until this one is verified. */
  | { readonly kind: 'install'; readonly tier: VoiceTier }
  | { readonly kind: 'remove' };

/** What this device has: the installed tier, and whether it can run the GPU tiers. */
export interface VoiceModelStatus {
  readonly installed: VoiceTier | null;
  /** A WebGPU adapter with `shader-f16`, which ggml's WebGPU backend requires, in a worker. */
  readonly gpu: boolean;
}

export type ModelWorkerToMain =
  | { readonly kind: 'status'; readonly status: VoiceModelStatus }
  /** Whole per-mille steps only, so a download of any size posts at most a thousand. */
  | { readonly kind: 'progress'; readonly received: number; readonly total: number }
  | { readonly kind: 'installed' }
  | { readonly kind: 'removed' }
  | { readonly kind: 'failed'; readonly reason: ModelFailure };

/** `gpu`: the tier runs on WebGPU and this browser gives no adapter that can run it. */
export type ModelFailure = 'network' | 'integrity' | 'storage' | 'gpu';
