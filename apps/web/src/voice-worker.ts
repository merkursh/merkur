/**
 * The voice worker: on-device speech recognition with whisper.cpp.
 *
 * This realm is served `connect-src 'none'`, as is the whisper module every one
 * of its pthreads loads: it holds microphone audio, transcripts and the screen
 * text used as a prompt, and nothing in it can open a connection. It is handed
 * the installed tier and its compiled WebAssembly module, the CPU one or the
 * WebGPU one, and reads the verified models, the tier's recogniser and the
 * speech detector, from OPFS.
 *
 * It lives while the virtual keyboard is visible and the model is installed,
 * and is terminated when the keyboard hides or the page is hidden, which frees
 * the model's memory before a phone evicts the app for it.
 */

import {
  createWhisperRuntime,
  type ModelSource,
  WHISPER_NO_GPU,
  WhisperError,
  type WhisperFactory,
  type WhisperRuntime,
} from '@merkur/whisper-wasm';
import {
  VOICE_RECOGNISERS,
  VOICE_VAD_MODEL,
  type VoiceModel,
  type VoiceRecogniser,
} from '@merkur/whisper-wasm/model';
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
  load: (source: ModelSource) => void | Promise<void>,
): Promise<void> {
  const file = await root.getFileHandle(model.file);
  const access = await file.createSyncAccessHandle();
  try {
    await load(readAhead(access));
  } finally {
    access.close();
  }
}

/**
 * One load at a time, in any tab: a sync access handle is exclusive, so a load
 * that opened a model another load still holds would be refused. The load of a
 * worker just terminated counts: the keyboard shown again starts the next one
 * before the browser has let go of the last one's handle.
 */
async function loadModels(runtime: WhisperRuntime, recogniser: VoiceRecogniser): Promise<void> {
  await navigator.locks.request(VOICE_MODEL_LOCK, async () => {
    const root = await navigator.storage.getDirectory();
    await openModel(root, recogniser, (source) =>
      runtime.load(source, { useGpu: recogniser.backend === 'gpu' }),
    );
    await openModel(root, VOICE_VAD_MODEL, (source) => {
      runtime.loadVad(source);
    });
  });
}

/** The module factory for the recogniser's backend; its WebAssembly comes from the main thread. */
async function whisperFactory(recogniser: VoiceRecogniser): Promise<WhisperFactory> {
  const pkg =
    recogniser.backend === 'gpu'
      ? await import('@merkur/whisper-wasm/pkg-gpu')
      : await import('@merkur/whisper-wasm/pkg');
  return pkg.default;
}

/**
 * One decode before the first utterance: it compiles nothing (the module is
 * compiled) but faults in the weights and sizes ggml's buffers, so the first
 * real final is as fast as every later one.
 */
async function warm(
  runtime: WhisperRuntime,
  threads: number,
  recogniser: VoiceRecogniser,
): Promise<void> {
  runtime.pcm(WHISPER_SAMPLE_RATE).fill(0);
  await runtime.transcribe(
    {
      samples: WHISPER_SAMPLE_RATE,
      threads,
      partial: true,
      segmented: false,
      beamSize: 1,
      shortened: recogniser.window === 'utterance',
      prompt: '',
    },
    () => false,
  );
}

async function init(command: Extract<MainToVoiceWorker, { kind: 'init' }>): Promise<void> {
  const { settings } = command;
  const recogniser = VOICE_RECOGNISERS[command.tier];
  let active: VoiceDecoder;
  // Every step up to `ready` reports its failure: the main thread has no other
  // way to learn that this worker will never decode.
  try {
    const runtime = await createWhisperRuntime(
      await whisperFactory(recogniser),
      command.module,
      settings.finalThreads,
      () => {},
    );
    await loadModels(runtime, recogniser);
    await warm(runtime, settings.finalThreads, recogniser);
    active = createVoiceDecoder(
      pcmChannelFrom(command.channel),
      runtime,
      {
        partial: (utterance, transcript) => post({ kind: 'partial', utterance, transcript }),
        final: (utterance, fixed, tail) => post({ kind: 'final', utterance, fixed, tail }),
      },
      { ...settings, shortened: recogniser.window === 'utterance' },
    );
  } catch (error) {
    // A GPU tier where the browser no longer gives a WebGPU adapter with
    // shader-f16: the model is sound, the device is not.
    const gpu = error instanceof WhisperError && error.status === WHISPER_NO_GPU;
    post({ kind: 'failed', reason: gpu ? 'gpu' : 'model' });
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
