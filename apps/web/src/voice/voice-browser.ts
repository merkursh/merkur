/**
 * The browser's half of voice input: the realms, the compiled module and the
 * thread budget a {@link VoiceController} runs on.
 */

import type { VoiceEngine, VoiceTier } from '@merkur/whisper-wasm/model';
import whisperWasmUrl from '@merkur/whisper-wasm/pkg/wasm?url';
import streamingWasmUrl from '@merkur/whisper-wasm/pkg-streaming/wasm?url';
import relaxedStreamingWasmUrl from '@merkur/whisper-wasm/pkg-streaming-relaxed/wasm?url';
import { hasRelaxedSimd } from '@merkur/whisper-wasm/streaming';
import captureWorkletUrl from './voice-capture-worklet.ts?worker&url';
import { createBrowserCaptureGraph, type VoiceEnvironment } from './voice-controller';
import { installedVoiceTier } from './voice-model-client';
import type {
  RehearsalResult,
  RehearseCommand,
  VoiceWorkerSettings,
} from './voice-worker-protocol';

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

const MODULE_URL: Record<VoiceEngine, string> = {
  whisper: whisperWasmUrl,
  streaming: hasRelaxedSimd() ? relaxedStreamingWasmUrl : streamingWasmUrl,
};

/**
 * Each engine's module, compiled once per page: the voice worker comes and
 * goes with the keyboard, and recompiling a module the size of whisper.cpp on
 * each return would put that cost in front of the next utterance's final.
 */
const compiled = new Map<VoiceEngine, Promise<WebAssembly.Module>>();

function compileEngine(engine: VoiceEngine): Promise<WebAssembly.Module> {
  const cached = compiled.get(engine);
  if (cached !== undefined) return cached;
  const pending = WebAssembly.compileStreaming(fetch(MODULE_URL[engine]));
  compiled.set(engine, pending);
  pending.catch(() => {
    if (compiled.get(engine) === pending) compiled.delete(engine);
  });
  return pending;
}

function createVoiceWorker(): Worker {
  return new Worker(new URL('../voice-worker.ts', import.meta.url), {
    type: 'module',
    name: 'voice',
  });
}

/** Runs the streaming recogniser on blank weights, in a worker of its own. */
async function rehearseStreaming(): Promise<boolean> {
  const module = await compileEngine('streaming');
  const worker = createVoiceWorker();
  try {
    return await new Promise<boolean>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<RehearsalResult>) => {
        if (data.kind === 'rehearsed') resolve(data.keepsUp);
        else reject(new Error('the streaming recogniser did not start'));
      };
      worker.onerror = () => reject(new Error('the voice worker did not start'));
      worker.postMessage({
        kind: 'rehearse',
        module,
        settings: voiceWorkerSettings(),
      } satisfies RehearseCommand);
    });
  } finally {
    worker.terminate();
  }
}

let recommended: Promise<VoiceTier | null> | null = null;

/**
 * The size this device runs best, measured once per page; null when it could not
 * be, offline for one. Large, where it keeps up with speech: a commit then waits
 * for nothing but the last words. Elsewhere Small: Medium decodes the last phrase
 * again after it ends, at more work than Large does on it, so a device too slow
 * for Large waits on Medium for seconds.
 */
export function recommendedVoiceTier(): Promise<VoiceTier | null> {
  recommended ??= rehearseStreaming().then(
    (keepsUp) => (keepsUp ? 'large' : 'small'),
    () => {
      recommended = null;
      return null;
    },
  );
  return recommended;
}

export const BROWSER_VOICE_ENVIRONMENT: VoiceEnvironment = {
  getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
  createCaptureGraph: (onMessage) => createBrowserCaptureGraph(captureWorkletUrl, onMessage),
  createWorker: createVoiceWorker,
  compileEngine,
  installedTier: installedVoiceTier,
  settings: voiceWorkerSettings,
};
