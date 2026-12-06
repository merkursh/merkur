/** Messages between the main thread and the voice model download worker. */

export type MainToModelWorker =
  | { readonly kind: 'status' }
  | { readonly kind: 'install' }
  | { readonly kind: 'remove' };

export type ModelWorkerToMain =
  | { readonly kind: 'status'; readonly installed: boolean }
  /** Whole per-mille steps only, so a 60 MB download posts at most a thousand. */
  | { readonly kind: 'progress'; readonly received: number; readonly total: number }
  | { readonly kind: 'installed' }
  | { readonly kind: 'removed' }
  | { readonly kind: 'failed'; readonly reason: ModelFailure };

export type ModelFailure = 'network' | 'integrity' | 'storage';
