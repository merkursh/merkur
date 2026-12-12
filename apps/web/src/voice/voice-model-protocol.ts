/** Messages between the main thread and the voice model download worker. */

/**
 * The Web Lock over the model files in OPFS. The voice worker holds it shared
 * while it reads them; an install or a removal holds it exclusively. OPFS
 * refuses to remove or rewrite a file an open sync access handle holds, and a
 * load must never read a file an install is rewriting.
 */
export const VOICE_MODEL_LOCK = 'merkur-voice-models';

export type MainToModelWorker =
  | { readonly kind: 'status' }
  | { readonly kind: 'install' }
  | { readonly kind: 'remove' };

export type ModelWorkerToMain =
  | { readonly kind: 'status'; readonly installed: boolean }
  /** Whole per-mille steps only, so a download of any size posts at most a thousand. */
  | { readonly kind: 'progress'; readonly received: number; readonly total: number }
  | { readonly kind: 'installed' }
  | { readonly kind: 'removed' }
  | { readonly kind: 'failed'; readonly reason: ModelFailure };

export type ModelFailure = 'network' | 'integrity' | 'storage';
