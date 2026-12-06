/**
 * Downloads the voice models into OPFS and verifies them.
 *
 * Its own realm on purpose: this worker is the one piece of voice input that
 * touches the network (the app's own `/models/`, under the document's
 * `connect-src 'self'`), and it never sees audio or text. The voice worker,
 * which does, is served `connect-src 'none'` and only reads the verified files.
 *
 * Each file streams to a sync access handle as it arrives and is hashed
 * incrementally, so a download never holds a model in memory. The set is
 * installed only once every length and SHA-256 matches its pin, which is
 * recorded by one marker file beside them; the marker is what "installed"
 * means, and its name carries every digest, so a build that changes any model
 * installs afresh.
 */

import {
  VOICE_MODELS,
  VOICE_MODELS_BYTES,
  type VoiceModel,
  voiceModelPath,
} from '@merkur/whisper-wasm/model';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type {
  MainToModelWorker,
  ModelFailure,
  ModelWorkerToMain,
} from './voice/voice-model-protocol';

const MARKER = `whisper-${VOICE_MODELS.map((model) => model.sha256.slice(0, 8)).join('-')}.verified`;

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

async function installed(): Promise<boolean> {
  const root = await navigator.storage.getDirectory();
  if (!(await exists(root, MARKER))) return false;
  for (const model of VOICE_MODELS) if (!(await exists(root, model.file))) return false;
  return true;
}

/** Every voice model file but the pinned set's: a new build's models replace the old. */
async function removeStale(root: FileSystemDirectoryHandle, keep: boolean): Promise<void> {
  const kept = new Set([MARKER, ...VOICE_MODELS.map((model) => model.file)]);
  const names: string[] = [];
  for await (const name of root.keys()) {
    if (!name.startsWith('whisper-')) continue;
    if (keep && kept.has(name)) continue;
    names.push(name);
  }
  for (const name of names) await root.removeEntry(name);
}

/**
 * Streams one model into OPFS and verifies it. `before` is what the earlier
 * models of the set already received, so progress runs over the whole set.
 */
async function installModel(
  root: FileSystemDirectoryHandle,
  model: VoiceModel,
  before: number,
): Promise<void> {
  const response = await fetch(voiceModelPath(model)).catch(() => {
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
      const permille = Math.floor(((before + received) * 1000) / VOICE_MODELS_BYTES);
      if (permille !== reportedPermille) {
        reportedPermille = permille;
        post({ kind: 'progress', received: before + received, total: VOICE_MODELS_BYTES });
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

async function install(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await removeStale(root, false);
  let before = 0;
  for (const model of VOICE_MODELS) {
    await installModel(root, model, before);
    before += model.bytes;
  }
  await root.getFileHandle(MARKER, { create: true });
}

let busy: Promise<void> = Promise.resolve();

self.onmessage = (event: MessageEvent<MainToModelWorker>): void => {
  const command = event.data;
  // One operation at a time, in the order asked.
  busy = busy.then(async () => {
    if (command.kind === 'status') {
      post({ kind: 'status', installed: await installed() });
      return;
    }
    if (command.kind === 'remove') {
      await removeStale(await navigator.storage.getDirectory(), false);
      post({ kind: 'removed' });
      return;
    }
    try {
      if (!(await installed())) await install();
      post({ kind: 'installed' });
    } catch (error) {
      post({ kind: 'failed', reason: error instanceof InstallError ? error.reason : 'storage' });
    }
  });
};
