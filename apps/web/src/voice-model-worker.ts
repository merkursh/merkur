/**
 * Downloads the voice models into OPFS and verifies them.
 *
 * Its own realm on purpose: this worker is the one piece of voice input that
 * touches the network (the app's own `/models/`, under the document's
 * `connect-src 'self'`), and it never sees audio or text. The voice worker,
 * which does, is served `connect-src 'none'` and only reads the verified files.
 *
 * Each file streams to a sync access handle as it arrives and is hashed
 * incrementally, so a download never holds a model in memory, and one that was
 * interrupted continues from what its file holds (`voice-model-download.ts`).
 * A tier's set is installed only once every length and SHA-256 matches its
 * pin, which is recorded by one marker file beside them; the marker is what
 * "installed" means, and its name carries every digest, so a build that
 * changes any model installs afresh. One tier is installed at a time.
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
import { downloadModel, InstallError } from './voice/voice-model-download';
import {
  type MainToModelWorker,
  type ModelWorkerToMain,
  VOICE_MODEL_LOCK,
  type VoiceModelPart,
  type VoiceModelStatus,
} from './voice/voice-model-protocol';

/** A tier's marker: its name carries every digest of the set. */
function marker(tier: VoiceTier): string {
  return `whisper-${voiceModelSet(tier)
    .map((model) => model.sha256.slice(0, 8))
    .join('-')}.verified`;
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

/**
 * Where the models live, or null with no origin storage at all (Gecko's
 * private windows refuse OPFS with a SecurityError): nothing can be installed
 * there, and an install says why.
 */
async function modelStorage(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await navigator.storage.getDirectory();
  } catch (error) {
    if (error instanceof DOMException && error.name === 'SecurityError') return null;
    throw error;
  }
}

/** The tier whose marker and every file are present; an install leaves at most one. */
async function installedTier(root: FileSystemDirectoryHandle): Promise<VoiceTier | null> {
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

/**
 * The tier an unfinished download left part of, and how much of its recogniser
 * is here; an install leaves at most one.
 */
async function partialTier(
  root: FileSystemDirectoryHandle,
  installed: VoiceTier | null,
): Promise<VoiceModelPart | null> {
  for (const tier of VOICE_TIERS) {
    if (tier === installed) continue;
    const received = await root
      .getFileHandle(VOICE_RECOGNISERS[tier].file)
      .then((handle) => handle.getFile())
      .then(
        (file) => file.size,
        () => 0,
      );
    if (received > 0) return { tier, received };
  }
  return null;
}

async function status(): Promise<VoiceModelStatus> {
  const [root, gpu] = await Promise.all([modelStorage(), gpuAvailable()]);
  if (root === null) return { installed: null, part: null, gpu };
  const installed = await installedTier(root);
  return { installed, part: await partialTier(root, installed), gpu };
}

/**
 * Every voice model file but the sets and markers of `keep`. Markers go first,
 * so no set reads as installed while its files go.
 */
async function removeExcept(
  root: FileSystemDirectoryHandle,
  keep: readonly VoiceTier[],
): Promise<void> {
  const kept = new Set(
    keep.flatMap((tier) => [marker(tier), ...voiceModelSet(tier).map((model) => model.file)]),
  );
  const markers: string[] = [];
  const files: string[] = [];
  for await (const name of root.keys()) {
    if (!name.startsWith('whisper-') || kept.has(name)) continue;
    (name.endsWith('.verified') ? markers : files).push(name);
  }
  for (const name of [...markers, ...files]) await root.removeEntry(name);
}

/** Aborted by a stop. A worker runs one command, so it is never needed again after. */
const stopping = new AbortController();

/**
 * Brings one model into OPFS, verified. `before` is what the earlier models of
 * the set already received, so progress runs over the whole set.
 */
async function installModel(
  root: FileSystemDirectoryHandle,
  model: VoiceModel,
  before: number,
  total: number,
): Promise<void> {
  const file = await root.getFileHandle(model.file, { create: true });
  const access = await file.createSyncAccessHandle().catch(() => {
    throw new InstallError('storage');
  });
  let reportedPermille = -1;
  // OPFS is the model's only cache: the HTTP cache would hold a second copy of
  // it, and could serve a damaged one again to every retry.
  const request = (from: number): Promise<Response> =>
    fetch(voiceModelPath(model), {
      cache: 'no-store',
      signal: stopping.signal,
      headers: from === 0 ? {} : { range: `bytes=${from}-` },
    });
  try {
    await downloadModel(model, access, request, (received) => {
      const permille = Math.floor(((before + received) * 1000) / total);
      if (permille === reportedPermille) return;
      reportedPermille = permille;
      post({ kind: 'progress', received: before + received, total });
    });
  } finally {
    access.close();
  }
}

/**
 * Installs `tier`'s set, unless it is the one here, beside the one installed
 * now, which keeps working until the new set is verified: its marker is written, and only then is the old set
 * removed. A file the installed set already verified (the speech gate) is kept,
 * and counts as received. An install the network failed, or one that was
 * stopped, leaves what arrived for the next one to continue; any other failure
 * removes what it wrote.
 */
async function install(tier: VoiceTier): Promise<void> {
  if (VOICE_RECOGNISERS[tier].backend === 'gpu' && !(await gpuAvailable())) {
    throw new InstallError('gpu');
  }
  const root = await navigator.storage.getDirectory();
  const current = await installedTier(root);
  if (current === tier) return;
  const verified = new Set(
    current === null ? [] : voiceModelSet(current).map((model) => model.file),
  );
  await removeExcept(root, current === null ? [tier] : [current, tier]);
  const total = voiceModelSetBytes(tier);
  let before = 0;
  try {
    for (const model of voiceModelSet(tier)) {
      if (!verified.has(model.file)) await installModel(root, model, before, total);
      before += model.bytes;
    }
  } catch (error) {
    if (!(error instanceof InstallError) || error.reason !== 'network') {
      await removeExcept(root, current === null ? [] : [current]);
    }
    throw error;
  }
  await root.getFileHandle(marker(tier), { create: true });
  await removeExcept(root, [tier]);
}

/**
 * Every command is answered, however it ends: the main thread waits for the
 * answer, and a rejection in a worker reaches no handler there.
 */
async function answer(
  command: Exclude<MainToModelWorker, { kind: 'stop' }>,
): Promise<ModelWorkerToMain> {
  try {
    // The marker is written last and removed first, so a status needs no lock: a
    // set being installed or removed reads as not installed.
    if (command.kind === 'status') return { kind: 'status', status: await status() };
    // A stop also gives up the wait for the lock.
    const wait = { signal: stopping.signal };
    return await navigator.locks.request(VOICE_MODEL_LOCK, wait, async () => {
      if (command.kind === 'remove') {
        await removeExcept(await navigator.storage.getDirectory(), []);
        return { kind: 'removed' };
      }
      await install(command.tier);
      return { kind: 'installed' };
    });
  } catch (error) {
    if (stopping.signal.aborted) return { kind: 'stopped' };
    return { kind: 'failed', reason: error instanceof InstallError ? error.reason : 'storage' };
  }
}

let busy: Promise<void> = Promise.resolve();

// A dedicated worker: only the same-origin document that created it can post to it.
// codeql[js/missing-origin-check]
self.onmessage = (event: MessageEvent<MainToModelWorker>): void => {
  const command = event.data;
  if (command.kind === 'stop') {
    stopping.abort();
    return;
  }
  // One operation at a time, in the order asked.
  busy = busy.then(async () => post(await answer(command)));
};
