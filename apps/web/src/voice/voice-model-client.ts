/**
 * The main thread's handle on the voice model download worker. The worker is
 * started per operation and closed after it: installing a model is rare, and a
 * resident worker would hold nothing worth keeping. It answers every command,
 * so each call here settles.
 */

import type { MainToModelWorker, ModelFailure, ModelWorkerToMain } from './voice-model-protocol';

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

export async function voiceModelInstalled(): Promise<boolean> {
  const answer = await run({ kind: 'status' });
  return answer.kind === 'status' && answer.installed;
}

type InstallProgress = (received: number, total: number) => void;

/**
 * The install running now. The keyboard's offer and the settings row can both
 * ask for the models; a second ask joins the running install and hears its
 * progress, so two workers never write the same files.
 */
let running: {
  readonly result: Promise<ModelInstallResult>;
  readonly listeners: Set<InstallProgress>;
} | null = null;

async function install(listeners: ReadonlySet<InstallProgress>): Promise<ModelInstallResult> {
  // Without persistence the browser may evict the model under storage pressure,
  // and the next press would offer the download again. Asked for, not required.
  await navigator.storage.persist().catch(() => false);
  const answer = await run({ kind: 'install' }, (received, total) => {
    for (const listener of listeners) listener(received, total);
  });
  if (answer.kind === 'installed') return { ok: true };
  return { ok: false, reason: answer.kind === 'failed' ? answer.reason : 'storage' };
}

export function installVoiceModel(onProgress: InstallProgress): Promise<ModelInstallResult> {
  if (running === null) {
    const listeners = new Set<InstallProgress>();
    const result = install(listeners);
    const current = { result, listeners };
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

/** Whether the models are gone from this device. */
export async function removeVoiceModel(): Promise<boolean> {
  return (await run({ kind: 'remove' })).kind === 'removed';
}
