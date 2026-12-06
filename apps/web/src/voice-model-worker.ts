/**
 * Downloads the voice model into OPFS and verifies it.
 *
 * Its own realm on purpose: this worker is the one piece of voice input that
 * touches the network (the app's own `/models/`, under the document's
 * `connect-src 'self'`), and it never sees audio or text. The voice worker,
 * which does, is served `connect-src 'none'` and only reads the verified file.
 *
 * The file streams to a sync access handle as it arrives and is hashed
 * incrementally, so a download never holds the model in memory. It is
 * installed only once its length and SHA-256 match the pinned model, which is
 * recorded by a marker file beside it; the marker is what "installed" means.
 */

import { VOICE_MODEL, VOICE_MODEL_PATH } from '@merkur/whisper-wasm/model';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type {
  MainToModelWorker,
  ModelFailure,
  ModelWorkerToMain,
} from './voice/voice-model-protocol';

const MARKER = `${VOICE_MODEL.file}.verified`;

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
  return (await exists(root, MARKER)) && (await exists(root, VOICE_MODEL.file));
}

/** Every voice model file but the pinned one's: a new build's model replaces the old. */
async function removeStale(root: FileSystemDirectoryHandle, keep: boolean): Promise<void> {
  const names: string[] = [];
  for await (const name of root.keys()) {
    if (!name.startsWith('whisper-')) continue;
    if (keep && (name === VOICE_MODEL.file || name === MARKER)) continue;
    names.push(name);
  }
  for (const name of names) await root.removeEntry(name);
}

async function install(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await removeStale(root, false);
  const response = await fetch(VOICE_MODEL_PATH).catch(() => {
    throw new InstallError('network');
  });
  const body = response.body;
  if (!response.ok || body === null) throw new InstallError('network');

  const file = await root.getFileHandle(VOICE_MODEL.file, { create: true });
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
      if (received + chunk.value.length > VOICE_MODEL.bytes) throw new InstallError('integrity');
      hash.update(chunk.value);
      if (access.write(chunk.value, { at: received }) !== chunk.value.length) {
        throw new InstallError('storage');
      }
      received += chunk.value.length;
      const permille = Math.floor((received * 1000) / VOICE_MODEL.bytes);
      if (permille !== reportedPermille) {
        reportedPermille = permille;
        post({ kind: 'progress', received, total: VOICE_MODEL.bytes });
      }
    }
    access.flush();
  } finally {
    access.close();
  }
  if (received !== VOICE_MODEL.bytes || bytesToHex(hash.digest()) !== VOICE_MODEL.sha256) {
    await root.removeEntry(VOICE_MODEL.file);
    throw new InstallError('integrity');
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
