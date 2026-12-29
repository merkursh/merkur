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
  /** End the install that is running or waiting; it answers once it let go of its file. */
  | { readonly kind: 'stop' }
  | { readonly kind: 'remove' };

/** What an unfinished download left: the bytes of `tier`'s recogniser already here. */
export interface VoiceModelPart {
  readonly tier: VoiceTier;
  readonly received: number;
}

/** What this device has. */
export interface VoiceModelStatus {
  readonly installed: VoiceTier | null;
  /** A download that has not finished, or one still running; an install continues it. */
  readonly part: VoiceModelPart | null;
}

export type ModelWorkerToMain =
  | { readonly kind: 'status'; readonly status: VoiceModelStatus }
  /** Whole per-mille steps only, so a download of any size posts at most a thousand. */
  | { readonly kind: 'progress'; readonly received: number; readonly total: number }
  | { readonly kind: 'installed' }
  /** Ended as asked; what arrived stays for the next install to continue. */
  | { readonly kind: 'stopped' }
  | { readonly kind: 'removed' }
  | { readonly kind: 'failed'; readonly reason: ModelFailure };

export type ModelFailure = 'network' | 'integrity' | 'storage';
