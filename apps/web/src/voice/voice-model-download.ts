/**
 * Streams one voice model into its file, from wherever the last attempt left
 * it, and verifies the whole.
 *
 * What is on disk is the only record of progress: a model's file name carries
 * its digest, so bytes already in the file are that model's or damaged, and
 * the digest at the end tells which. An attempt therefore re-reads the bytes it
 * has into the hash and asks for the rest. A page the phone put away, a dead
 * network or a stopped download costs what had not arrived, never what had.
 */

import type { VoiceModel } from '@merkur/whisper-wasm/model';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { ModelFailure } from './voice-model-protocol';

export class InstallError extends Error {
  constructor(readonly reason: ModelFailure) {
    super(reason);
  }
}

/** The part of a `FileSystemSyncAccessHandle` a download needs. */
export type ModelFile = Pick<
  FileSystemSyncAccessHandle,
  'read' | 'write' | 'truncate' | 'getSize' | 'flush'
>;

/** Asks for a model from byte `from` on; rejects when the network does. */
export type ModelRequest = (from: number) => Promise<Response>;

const REHASH_BYTES = 4 * 1024 * 1024;
const OK = 200;
const PARTIAL_CONTENT = 206;

/** Hashes what the file already holds and returns how much that is. */
function resume(
  file: ModelFile,
  model: VoiceModel,
  hash: ReturnType<typeof sha256.create>,
): number {
  const held = file.getSize();
  // Longer than the model: not a prefix of it.
  if (held > model.bytes) {
    file.truncate(0);
    return 0;
  }
  const buffer = new Uint8Array(Math.min(REHASH_BYTES, held));
  let at = 0;
  while (at < held) {
    const count = file.read(buffer, { at });
    if (count === 0) break;
    hash.update(buffer.subarray(0, count));
    at += count;
  }
  return at;
}

/** The next bytes, or null at the end: the body's own, or where the network or a stop cut it. */
async function nextChunk(
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>,
): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const chunk = await reader.read();
    return chunk.done ? null : chunk.value;
  } catch (error) {
    if (error instanceof TypeError) return null;
    if (error instanceof DOMException && error.name === 'AbortError') return null;
    throw error;
  }
}

/**
 * A response that breaks off after delivering something is asked for again from
 * there, as often as each attempt delivers; one that delivers nothing ends the
 * download, and the file keeps what arrived.
 */
export async function downloadModel(
  model: VoiceModel,
  file: ModelFile,
  request: ModelRequest,
  onReceived: (received: number) => void,
): Promise<void> {
  const hash = sha256.create();
  let received = resume(file, model, hash);
  onReceived(received);
  while (received < model.bytes) {
    const from = received;
    const response = await request(from).catch(() => {
      throw new InstallError('network');
    });
    const body = response.body;
    if (response.status !== (from === 0 ? OK : PARTIAL_CONTENT) || body === null) {
      throw new InstallError('network');
    }
    const reader = body.getReader();
    for (;;) {
      const chunk = await nextChunk(reader);
      if (chunk === null) break;
      if (received + chunk.length > model.bytes) {
        file.truncate(0);
        throw new InstallError('integrity');
      }
      if (file.write(chunk, { at: received }) !== chunk.length) throw new InstallError('storage');
      hash.update(chunk);
      received += chunk.length;
      onReceived(received);
    }
    if (received === from) throw new InstallError('network');
  }
  file.flush();
  if (bytesToHex(hash.digest()) !== model.sha256) {
    file.truncate(0);
    throw new InstallError('integrity');
  }
}
