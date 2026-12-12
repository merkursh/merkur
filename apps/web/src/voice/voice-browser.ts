/**
 * The browser's half of voice input: the realms, the compiled module and the
 * thread budget a {@link VoiceController} runs on.
 */

import type { VoiceRecogniser } from '@merkur/whisper-wasm/model';
import whisperWasmUrl from '@merkur/whisper-wasm/pkg/wasm?url';
import whisperGpuWasmUrl from '@merkur/whisper-wasm/pkg-gpu/wasm?url';
import captureWorkletUrl from './voice-capture-worklet.ts?worker&url';
import { createBrowserCaptureGraph, type VoiceEnvironment } from './voice-controller';
import { installedVoiceTier } from './voice-model-client';
import type { VoiceWorkerSettings } from './voice-worker-protocol';

/**
 * Threads for the final decode: every core but one, which stays with the
 * terminal worker and the compositor. Partials run one thread fewer, so a
 * second core stays free while the user is still speaking. The ceiling of
 * four is where ggml's per-graph thread sync outgrows what another thread buys
 * on a phone's mixed cores; experiment E3 measures it against the terminal's
 * frame latency.
 */
function voiceWorkerSettings(): VoiceWorkerSettings {
  const cores = Math.max(1, navigator.hardwareConcurrency || 1);
  const finalThreads = Math.max(1, Math.min(4, cores - 1));
  return {
    finalThreads,
    partialThreads: Math.max(1, finalThreads - 1),
    finalBeamSize: 1,
  };
}

/**
 * Each backend's module, compiled once per page: the voice worker comes and
 * goes with the keyboard, and recompiling a module the size of whisper.cpp on
 * each return would put that cost in front of the next utterance's final.
 */
const compiled = new Map<VoiceRecogniser['backend'], Promise<WebAssembly.Module>>();

function compileWhisper(backend: VoiceRecogniser['backend']): Promise<WebAssembly.Module> {
  const cached = compiled.get(backend);
  if (cached !== undefined) return cached;
  const pending = WebAssembly.compileStreaming(
    fetch(backend === 'gpu' ? whisperGpuWasmUrl : whisperWasmUrl),
  );
  compiled.set(backend, pending);
  pending.catch(() => {
    if (compiled.get(backend) === pending) compiled.delete(backend);
  });
  return pending;
}

export const BROWSER_VOICE_ENVIRONMENT: VoiceEnvironment = {
  getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
  createCaptureGraph: (onMessage) => createBrowserCaptureGraph(captureWorkletUrl, onMessage),
  createWorker: () =>
    new Worker(new URL('../voice-worker.ts', import.meta.url), {
      type: 'module',
      name: 'voice',
    }),
  compileWhisper,
  installedTier: installedVoiceTier,
  settings: voiceWorkerSettings,
};
