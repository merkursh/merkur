/**
 * The voice worker: on-device speech recognition, with whisper.cpp or the
 * streaming recogniser, whichever the installed tier runs on.
 *
 * This realm is served `connect-src 'none'`, as is the module every one of its
 * pthreads loads: it holds microphone audio, transcripts and the screen's words,
 * and nothing in it can open a connection. It is handed the installed tier and
 * its compiled WebAssembly module, and reads the verified models, the tier's
 * recogniser and the speech detector, from OPFS.
 *
 * It lives while the virtual keyboard is visible and the model is installed,
 * and is terminated when the keyboard hides or the page is hidden, which frees
 * the model's memory before a phone evicts the app for it.
 */

import { createWhisperRuntime } from '@merkur/whisper-wasm';
import {
  VOICE_RECOGNISERS,
  VOICE_VAD_MODEL,
  type VoiceEngine,
  type VoiceModel,
  type VoiceRecogniser,
} from '@merkur/whisper-wasm/model';
import type { ModelSource, SpeechGate } from '@merkur/whisper-wasm/speech';
import {
  createStreamingRuntime,
  hasRelaxedSimd,
  type StreamingRuntime,
} from '@merkur/whisper-wasm/streaming';
import { pcmChannelFrom } from './voice/pcm-channel';
import { WHISPER_SAMPLE_RATE } from './voice/resampler';
import { createStreamingDecoder } from './voice/streaming-decoder';
import type { DecoderSink, VoiceDecoder } from './voice/utterance-loop';
import { createWhisperDecoder } from './voice/voice-decoder';
import { VOICE_MODEL_LOCK } from './voice/voice-model-protocol';
import { keepsUpWithSpeech } from './voice/voice-rehearsal';
import type {
  MainToVoiceWorker,
  RehearsalResult,
  RehearseCommand,
  UtteranceContext,
  VoiceWorkerToMain,
} from './voice/voice-worker-protocol';

declare const self: DedicatedWorkerGlobalScope;

let decoder: VoiceDecoder | null = null;
/** Contexts that arrive while the model is still loading. */
const earlyContexts: Array<{ utterance: number; context: UtteranceContext }> = [];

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
 * One load at a time, in any tab: a sync access handle is exclusive, so a load
 * that opened a model another load still holds would be refused. The load of a
 * worker just terminated counts: the keyboard shown again starts the next one
 * before the browser has let go of the last one's handle.
 */
async function loadModels(
  runtime: Pick<SpeechGate, 'loadVad'> & { load(source: ModelSource): void },
  recogniser: VoiceRecogniser,
): Promise<void> {
  await navigator.locks.request(VOICE_MODEL_LOCK, async () => {
    const root = await navigator.storage.getDirectory();
    await openModel(root, recogniser, runtime.load);
    await openModel(root, VOICE_VAD_MODEL, runtime.loadVad);
  });
}

type InitCommand = Extract<MainToVoiceWorker, { kind: 'init' }>;

const SINK: DecoderSink = {
  partial: (utterance, transcript) => post({ kind: 'partial', utterance, transcript }),
  final: (utterance, fixed, tail) => post({ kind: 'final', utterance, fixed, tail }),
};

/** `module`, the build this browser runs (`compileEngine`), with that build's own script. */
async function startStreaming(
  module: WebAssembly.Module,
  threads: number,
): Promise<StreamingRuntime> {
  const { default: factory } = hasRelaxedSimd()
    ? await import('@merkur/whisper-wasm/pkg-streaming-relaxed')
    : await import('@merkur/whisper-wasm/pkg-streaming');
  return createStreamingRuntime(factory, module, threads);
}

/**
 * Each engine's decoder, its models loaded and warm. The warm decode, of
 * silence, compiles nothing (the module is compiled) but faults in the weights
 * and sizes the engine's buffers, so the first utterance is as fast as every
 * later one.
 */
const DECODERS: Record<VoiceEngine, (command: InitCommand) => Promise<VoiceDecoder>> = {
  async whisper({ settings, module, tier, channel }) {
    const factory = (await import('@merkur/whisper-wasm/pkg')).default;
    const runtime = await createWhisperRuntime(factory, module, settings.finalThreads);
    await loadModels(runtime, VOICE_RECOGNISERS[tier]);
    runtime.pcm(WHISPER_SAMPLE_RATE).fill(0);
    runtime.transcribe(
      {
        samples: WHISPER_SAMPLE_RATE,
        threads: settings.finalThreads,
        partial: true,
        segmented: false,
        beamSize: 1,
        prompt: '',
      },
      () => false,
    );
    return createWhisperDecoder(pcmChannelFrom(channel), runtime, SINK, settings);
  },

  async streaming({ settings, module, tier, channel }) {
    const runtime = await startStreaming(module, settings.finalThreads);
    await loadModels(runtime, VOICE_RECOGNISERS[tier]);
    runtime.open('', false);
    runtime.finish(0, settings.finalThreads);
    return createStreamingDecoder(pcmChannelFrom(channel), runtime, SINK, settings);
  },
};

async function init(command: InitCommand): Promise<void> {
  let active: VoiceDecoder;
  // Every step up to `ready` reports its failure: the main thread has no other
  // way to learn that this worker will never decode.
  try {
    active = await DECODERS[VOICE_RECOGNISERS[command.tier].engine](command);
  } catch {
    post({ kind: 'failed', reason: 'model' });
    return;
  }
  decoder = active;
  for (const early of earlyContexts.splice(0)) active.setContext(early.utterance, early.context);
  post({ kind: 'ready' });
  active.run().catch(() => post({ kind: 'failed', reason: 'decode' }));
}

async function rehearse({ module, settings }: RehearseCommand): Promise<void> {
  let result: RehearsalResult;
  try {
    const runtime = await startStreaming(module, settings.finalThreads);
    runtime.rehearse();
    const keepsUp = keepsUpWithSpeech(runtime, settings.partialThreads, () => performance.now());
    result = { kind: 'rehearsed', keepsUp };
  } catch {
    result = { kind: 'failed' };
  }
  self.postMessage(result);
}

self.onmessage = (event: MessageEvent<MainToVoiceWorker | RehearseCommand>): void => {
  const command = event.data;
  if (command.kind === 'init') {
    void init(command);
    return;
  }
  if (command.kind === 'rehearse') {
    void rehearse(command);
    return;
  }
  const { utterance, context } = command;
  if (decoder === null) earlyContexts.push({ utterance, context });
  else decoder.setContext(utterance, context);
};
