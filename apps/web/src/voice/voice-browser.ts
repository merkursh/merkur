/**
 * The browser's half of voice input: the realms, the compiled module and the
 * thread budget a {@link VoiceController} runs on.
 */

import whisperWasmUrl from '@merkur/whisper-wasm/pkg/wasm?url';
import captureWorkletUrl from './voice-capture-worklet.ts?worker&url';
import { createBrowserCaptureGraph, type VoiceEnvironment } from './voice-controller';
import { voiceModelInstalled } from './voice-model-client';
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
 * Compiled once per page: the voice worker comes and goes with the keyboard,
 * and recompiling a module the size of whisper.cpp on each return would put
 * that cost in front of the next utterance's final.
 */
let compiled: Promise<WebAssembly.Module> | null = null;

function compileWhisper(): Promise<WebAssembly.Module> {
  if (compiled !== null) return compiled;
  const pending = WebAssembly.compileStreaming(fetch(whisperWasmUrl));
  compiled = pending;
  pending.catch(() => {
    if (compiled === pending) compiled = null;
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
  modelInstalled: voiceModelInstalled,
  settings: voiceWorkerSettings,
};
