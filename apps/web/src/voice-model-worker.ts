/**
 * Downloads the voice models into OPFS and verifies them.
 *
 * Its own realm on purpose: this worker is the one piece of voice input that
 * touches the network (the app's own `/models/`, under the document's
 * `connect-src 'self'`), and it never sees audio or text. The voice worker,
 * which does, is served `connect-src 'none'` and only reads the verified files.
 *
 * Each file streams to a sync access handle as it arrives and is hashed
 * incrementally, so a download never holds a model in memory. A tier's set is
 * installed only once every length and SHA-256 matches its pin, which is
 * recorded by one marker file beside them; the marker is what "installed"
 * means, and its name carries every digest, so a build that changes any model
 * installs afresh. One tier is installed at a time.
 */

import {
  VOICE_RECOGNISERS,
  VOICE_TIERS,
  type VoiceModel,
  type VoiceTier,
  voiceModelPath,
  voiceModelSet,
  voiceModelSetBytes,
} from '@merkur/whisper-wasm/model';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  type MainToModelWorker,
  type ModelFailure,
  type ModelWorkerToMain,
  VOICE_MODEL_LOCK,
  type VoiceModelStatus,
} from './voice/voice-model-protocol';

/** A tier's marker: its name carries every digest of the set. */
function marker(tier: VoiceTier): string {
  return `whisper-${voiceModelSet(tier)
    .map((model) => model.sha256.slice(0, 8))
    .join('-')}.verified`;
}

class InstallError extends Error {
  constructor(readonly reason: ModelFailure) {
    super(reason);
  }
}

function post(message: ModelWorkerToMain): void {
  self.postMessage(message);
}

async function exists(directory: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await directory.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

/** The tier whose marker and every file are present; an install leaves at most one. */
async function installedTier(): Promise<VoiceTier | null> {
  let root: FileSystemDirectoryHandle;
  try {
    root = await navigator.storage.getDirectory();
  } catch (error) {
    // No origin storage at all (Gecko's private windows refuse OPFS with a
    // SecurityError): nothing can be installed here, and an install says why.
    if (error instanceof DOMException && error.name === 'SecurityError') return null;
    throw error;
  }
  for (const tier of VOICE_TIERS) {
    if (!(await exists(root, marker(tier)))) continue;
    let complete = true;
    for (const model of voiceModelSet(tier)) complete &&= await exists(root, model.file);
    if (complete) return tier;
  }
  return null;
}

/**
 * Whether this realm can run the GPU tiers: a WebGPU adapter with
 * `shader-f16`, which ggml's WebGPU backend requires of its device. Asked in a
 * worker, as the voice worker will ask it.
 */
async function gpuAvailable(): Promise<boolean> {
  const gpu = navigator.gpu;
  if (gpu === undefined) return false;
  return gpu.requestAdapter().then(
    (adapter) => adapter?.features.has('shader-f16') ?? false,
    () => false,
  );
}

async function status(): Promise<VoiceModelStatus> {
  const [installed, gpu] = await Promise.all([installedTier(), gpuAvailable()]);
  return { installed, gpu };
}

/**
 * Every voice model file but `keep`'s set and marker. Markers go first, so no
 * set reads as installed while its files go.
 */
async function removeExcept(
  root: FileSystemDirectoryHandle,
  keep: VoiceTier | null,
): Promise<void> {
  const kept = new Set(
    keep === null ? [] : [marker(keep), ...voiceModelSet(keep).map((model) => model.file)],
  );
  const markers: string[] = [];
  const files: string[] = [];
  for await (const name of root.keys()) {
    if (!name.startsWith('whisper-') || kept.has(name)) continue;
    (name.endsWith('.verified') ? markers : files).push(name);
  }
  for (const name of [...markers, ...files]) await root.removeEntry(name);
}

/**
 * Streams one model into OPFS and verifies it. `before` is what the earlier
 * models of the set already received, so progress runs over the whole set.
 */
async function installModel(
  root: FileSystemDirectoryHandle,
  model: VoiceModel,
  before: number,
  total: number,
): Promise<void> {
  // OPFS is the model's only cache: the HTTP cache would hold a second copy of
  // it, and could serve a damaged one again to every retry.
  const response = await fetch(voiceModelPath(model), { cache: 'no-store' }).catch(() => {
    throw new InstallError('network');
  });
  const body = response.body;
  if (!response.ok || body === null) throw new InstallError('network');

  const file = await root.getFileHandle(model.file, { create: true });
  const access = await file.createSyncAccessHandle().catch(() => {
    throw new InstallError('storage');
  });
  const hash = sha256.create();
  let received = 0;
  let reportedPermille = -1;
  try {
    access.truncate(0);
    const reader = body.getReader();
    for (;;) {
      const chunk = await reader.read().catch(() => {
        throw new InstallError('network');
      });
      if (chunk.done) break;
      if (received + chunk.value.length > model.bytes) throw new InstallError('integrity');
      hash.update(chunk.value);
      if (access.write(chunk.value, { at: received }) !== chunk.value.length) {
        throw new InstallError('storage');
      }
      received += chunk.value.length;
      const permille = Math.floor(((before + received) * 1000) / total);
      if (permille !== reportedPermille) {
        reportedPermille = permille;
        post({ kind: 'progress', received: before + received, total });
      }
    }
    access.flush();
  } finally {
    access.close();
  }
  if (received !== model.bytes || bytesToHex(hash.digest()) !== model.sha256) {
    await root.removeEntry(model.file);
    throw new InstallError('integrity');
  }
}

/**
 * Installs `tier`'s set beside the one installed now, which keeps working until
 * the new set is verified: its marker is written, and only then is the old set
 * removed. A file the installed set already verified (the speech gate) is kept,
 * and counts as received. A failed install removes what it wrote.
 */
async function install(tier: VoiceTier): Promise<void> {
  if (VOICE_RECOGNISERS[tier].backend === 'gpu' && !(await gpuAvailable())) {
    throw new InstallError('gpu');
  }
  const root = await navigator.storage.getDirectory();
  const current = await installedTier();
  const verified = new Set(
    current === null ? [] : voiceModelSet(current).map((model) => model.file),
  );
  await removeExcept(root, current);
  const total = voiceModelSetBytes(tier);
  let before = 0;
  try {
    for (const model of voiceModelSet(tier)) {
      if (!verified.has(model.file)) await installModel(root, model, before, total);
      before += model.bytes;
    }
  } catch (error) {
    await removeExcept(root, current);
    throw error;
  }
  await root.getFileHandle(marker(tier), { create: true });
  await removeExcept(root, tier);
}

/**
 * Every command is answered, however it ends: the main thread waits for the
 * answer, and a rejection in a worker reaches no handler there.
 */
async function answer(command: MainToModelWorker): Promise<ModelWorkerToMain> {
  try {
    // The marker is written last and removed first, so a status needs no lock: a
    // set being installed or removed reads as not installed.
    if (command.kind === 'status') return { kind: 'status', status: await status() };
    return await navigator.locks.request(VOICE_MODEL_LOCK, async (): Promise<ModelWorkerToMain> => {
      if (command.kind === 'remove') {
        await removeExcept(await navigator.storage.getDirectory(), null);
        return { kind: 'removed' };
      }
      if ((await installedTier()) !== command.tier) await install(command.tier);
      return { kind: 'installed' };
    });
  } catch (error) {
    return { kind: 'failed', reason: error instanceof InstallError ? error.reason : 'storage' };
  }
}

let busy: Promise<void> = Promise.resolve();

// A dedicated worker: only the same-origin document that created it can post to it.
// codeql[js/missing-origin-check]
self.onmessage = (event: MessageEvent<MainToModelWorker>): void => {
  const command = event.data;
  // One operation at a time, in the order asked.
  busy = busy.then(async () => post(await answer(command)));
};
