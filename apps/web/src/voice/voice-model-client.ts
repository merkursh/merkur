/**
 * The main thread's handle on the voice model download worker. The worker is
 * started per operation and closed after it: installing a model is rare, and a
 * resident worker would hold nothing worth keeping. It answers every command,
 * so each call here settles.
 */

import type { VoiceTier } from '@merkur/whisper-wasm/model';
import type {
  MainToModelWorker,
  ModelFailure,
  ModelWorkerToMain,
  VoiceModelStatus,
} from './voice-model-protocol';

type ModelInstallResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: ModelFailure };

function run(
  command: MainToModelWorker,
  onProgress?: (received: number, total: number) => void,
): Promise<ModelWorkerToMain> {
  const worker = new Worker(new URL('../voice-model-worker.ts', import.meta.url), {
    type: 'module',
    name: 'voice-model',
  });
  return new Promise((resolve) => {
    worker.onmessage = (event: MessageEvent<ModelWorkerToMain>) => {
      const message = event.data;
      if (message.kind === 'progress') {
        onProgress?.(message.received, message.total);
        return;
      }
      worker.terminate();
      resolve(message);
    };
    worker.onerror = () => {
      worker.terminate();
      resolve({ kind: 'failed', reason: 'storage' });
    };
    worker.postMessage(command);
  });
}

const NOTHING_INSTALLED: VoiceModelStatus = { installed: null, gpu: false };

/** The tier on this device, and whether its browser runs the GPU tiers. */
export async function voiceModelStatus(): Promise<VoiceModelStatus> {
  const answer = await run({ kind: 'status' });
  return answer.kind === 'status' ? answer.status : NOTHING_INSTALLED;
}

/** The tier on this device, null when none is. */
export async function installedVoiceTier(): Promise<VoiceTier | null> {
  return (await voiceModelStatus()).installed;
}

type InstallProgress = (received: number, total: number) => void;

/**
 * The install running now. The keyboard's offer and the settings row can both
 * ask for a tier; an ask for the tier being installed joins it and hears its
 * progress, so two workers never write the same files. An ask for another tier
 * waits for it in the worker's lock.
 */
let running: {
  readonly tier: VoiceTier;
  readonly result: Promise<ModelInstallResult>;
  readonly listeners: Set<InstallProgress>;
} | null = null;

/** The tier being installed now, if any. */
export function installingVoiceTier(): VoiceTier | null {
  return running?.tier ?? null;
}

async function install(
  tier: VoiceTier,
  listeners: ReadonlySet<InstallProgress>,
): Promise<ModelInstallResult> {
  // Without persistence the browser may evict the model under storage pressure,
  // and the next press would offer the download again. Asked for, not required.
  await navigator.storage.persist().catch(() => false);
  const answer = await run({ kind: 'install', tier }, (received, total) => {
    for (const listener of listeners) listener(received, total);
  });
  if (answer.kind === 'installed') return { ok: true };
  return { ok: false, reason: answer.kind === 'failed' ? answer.reason : 'storage' };
}

export function installVoiceModel(
  tier: VoiceTier,
  onProgress: InstallProgress,
): Promise<ModelInstallResult> {
  if (running === null || running.tier !== tier) {
    const listeners = new Set<InstallProgress>();
    const result = install(tier, listeners);
    const current = { tier, result, listeners };
    running = current;
    const settle = (): void => {
      if (running === current) running = null;
    };
    result.then(settle, settle);
  }
  const { result, listeners } = running;
  listeners.add(onProgress);
  const leave = (): void => {
    listeners.delete(onProgress);
  };
  result.then(leave, leave);
  return result;
}

/** Whether every tier's models are gone from this device. */
export async function removeVoiceModel(): Promise<boolean> {
  return (await run({ kind: 'remove' })).kind === 'removed';
}
