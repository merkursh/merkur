/**
 * The voice worker: on-device speech recognition with whisper.cpp.
 *
 * This realm is served `connect-src 'none'`, as is the whisper module every one
 * of its pthreads loads: it holds microphone audio, transcripts and the screen
 * text used as a prompt, and nothing in it can open a connection. It is handed
 * the compiled WebAssembly module and reads the verified models, the
 * recogniser and the speech detector, from OPFS.
 *
 * It lives while the virtual keyboard is visible and the model is installed,
 * and is terminated when the keyboard hides or the page is hidden, which frees
 * the model's memory before a phone evicts the app for it.
 */

import { createWhisperRuntime, type ModelSource, type WhisperRuntime } from '@merkur/whisper-wasm';
import { VOICE_MODEL, VOICE_VAD_MODEL, type VoiceModel } from '@merkur/whisper-wasm/model';
import createWhisperModule from '@merkur/whisper-wasm/pkg';
import { pcmChannelFrom } from './voice/pcm-channel';
import { WHISPER_SAMPLE_RATE } from './voice/resampler';
import { createVoiceDecoder, type VoiceDecoder } from './voice/voice-decoder';
import { VOICE_MODEL_LOCK } from './voice/voice-model-protocol';
import type { MainToVoiceWorker, VoiceWorkerToMain } from './voice/voice-worker-protocol';

let decoder: VoiceDecoder | null = null;
/** Prompts that arrive while the model is still loading. */
const earlyPrompts: Array<{ utterance: number; prompt: string }> = [];

function post(message: VoiceWorkerToMain): void {
  self.postMessage(message);
}

/**
 * whisper.cpp's loader asks for every header field and tensor separately,
 * about 100,000 reads for a base model, and each read of an OPFS handle is a
 * call into the browser's file backend: read one by one, loading took 30 s.
 * Small reads are served from one sequential read-ahead buffer instead; a
 * read as large as the buffer (the big tensors) still goes from the file
 * straight into the WebAssembly heap.
 */
const READ_AHEAD_BYTES = 4 * 1024 * 1024;

function readAhead(access: FileSystemSyncAccessHandle): ModelSource {
  const buffer = new Uint8Array(READ_AHEAD_BYTES);
  /** The file range `buffer` holds. */
  let start = 0;
  let end = 0;
  return {
    size: access.getSize(),
    read(into, at) {
      if (into.length >= READ_AHEAD_BYTES) return access.read(into, { at });
      if (at < start || at + into.length > end) {
        start = at;
        end = at + access.read(buffer, { at });
      }
      const count = Math.min(into.length, end - at);
      into.set(buffer.subarray(at - start, at - start + count));
      return count;
    },
  };
}

async function openModel(
  root: FileSystemDirectoryHandle,
  model: VoiceModel,
  load: (source: ModelSource) => void,
): Promise<void> {
  const file = await root.getFileHandle(model.file);
  const access = await file.createSyncAccessHandle();
  try {
    load(readAhead(access));
  } finally {
    access.close();
  }
}

/**
 * Shared with every other load, exclusive with an install or a removal (in any
 * tab): OPFS refuses to remove a file an open sync access handle holds, and a
 * load must never read a file an install is rewriting.
 */
async function loadModels(runtime: WhisperRuntime): Promise<void> {
  await navigator.locks.request(VOICE_MODEL_LOCK, { mode: 'shared' }, async () => {
    const root = await navigator.storage.getDirectory();
    await openModel(root, VOICE_MODEL, (source) => runtime.load(source, { useGpu: false }));
    await openModel(root, VOICE_VAD_MODEL, (source) => runtime.loadVad(source));
  });
}

/**
 * One decode before the first utterance: it compiles nothing (the module is
 * compiled) but faults in the weights and sizes ggml's buffers, so the first
 * real final is as fast as every later one.
 */
function warm(runtime: WhisperRuntime, threads: number): void {
  runtime.pcm(WHISPER_SAMPLE_RATE).fill(0);
  runtime.transcribe(
    {
      samples: WHISPER_SAMPLE_RATE,
      threads,
      partial: true,
      segmented: false,
      beamSize: 1,
      prompt: '',
    },
    () => false,
  );
}

async function init(command: Extract<MainToVoiceWorker, { kind: 'init' }>): Promise<void> {
  const { settings } = command;
  let active: VoiceDecoder;
  // Every step up to `ready` reports its failure: the main thread has no other
  // way to learn that this worker will never decode.
  try {
    const runtime = await createWhisperRuntime(
      createWhisperModule,
      command.module,
      settings.finalThreads,
      () => {},
    );
    await loadModels(runtime);
    warm(runtime, settings.finalThreads);
    active = createVoiceDecoder(
      pcmChannelFrom(command.channel),
      runtime,
      {
        partial: (utterance, transcript) => post({ kind: 'partial', utterance, transcript }),
        final: (utterance, fixed, tail) => post({ kind: 'final', utterance, fixed, tail }),
      },
      settings,
    );
  } catch {
    post({ kind: 'failed', reason: 'model' });
    return;
  }
  decoder = active;
  for (const early of earlyPrompts.splice(0)) active.setPrompt(early.utterance, early.prompt);
  post({ kind: 'ready' });
  active.run().catch(() => post({ kind: 'failed', reason: 'decode' }));
}

// A dedicated worker: only the same-origin document that created it can post to it.
// codeql[js/missing-origin-check]
self.onmessage = (event: MessageEvent<MainToVoiceWorker>): void => {
  const command = event.data;
  if (command.kind === 'init') {
    void init(command);
    return;
  }
  if (decoder === null) earlyPrompts.push({ utterance: command.utterance, prompt: command.prompt });
  else decoder.setPrompt(command.utterance, command.prompt);
};
