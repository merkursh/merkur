/**
 * The voice replay harness's page (`scripts/run-voice-replay.ts` bundles and
 * serves it). It runs Merkur's own voice controller, capture worklet and voice
 * worker, with one substitution: the microphone is a MediaStream playing a
 * recorded utterance. The press is `begin()`, the release is `commit()` when
 * the recording ends, and the latency reported is release to final text,
 * through every production piece in between.
 */

import { TERMINAL_MODE_PREDICTION_SAFE } from '@merkur/shared';
import { VOICE_MODEL, VOICE_VAD_MODEL, type VoiceModel } from '@merkur/whisper-wasm/model';
import {
  createBrowserCaptureGraph,
  createVoiceController,
  type VoiceController,
  type VoicePhase,
} from '../apps/web/src/voice/voice-controller';
import type { VoiceWorkerSettings } from '../apps/web/src/voice/voice-worker-protocol';

/** A microphone's usual rate; the capture worklet resamples it to 16 kHz as it would on a device. */
export const REPLAY_PLAYBACK_RATE = 48_000;

export interface ReplayConfig {
  /** URL of the candidate model, written into OPFS under the shipped model's name. */
  readonly modelUrl: string;
  /** URL of the speech detector, written under the shipped detector's name. */
  readonly vadModelUrl: string;
  /** Clip ids; each is served at `/clips/<id>` as mono f32le at {@link REPLAY_PLAYBACK_RATE}. */
  readonly clips: readonly string[];
  readonly settings: VoiceWorkerSettings;
  readonly mode: 'prose' | 'command';
  /** Screen text the command-mode prompt is given. */
  readonly vocabulary: string;
  /** Time from the end of the recording to the release. */
  readonly releaseTailMs: number;
}

export interface ReplayClipResult {
  readonly id: string;
  readonly text: string;
  readonly audioMs: number;
  /** Release to the final transcript. */
  readonly releaseToFinalMs: number;
  readonly partials: number;
  /** Start of the recording to the first non-empty partial; null when none came. */
  readonly firstPartialMs: number | null;
  /** Gaps between consecutive partials. */
  readonly partialGapsMs: readonly number[];
}

export interface ReplayModelResult {
  /** `attach()` to the worker's warm `ready`, including model load and warm-up. */
  readonly loadMs: number;
  readonly clips: readonly ReplayClipResult[];
  readonly failure: string | null;
}

interface Waiter {
  readonly until: (phase: VoicePhase) => boolean;
  readonly resolve: () => void;
}

let compiled: Promise<WebAssembly.Module> | null = null;

async function installModel(url: string, model: VoiceModel): Promise<void> {
  const bytes = await (await fetch(url)).arrayBuffer();
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(model.file, { create: true });
  const writable = await handle.createWritable();
  await writable.write(bytes);
  await writable.close();
}

async function clipBuffer(context: AudioContext, id: string): Promise<AudioBuffer> {
  const samples = new Float32Array(await (await fetch(`/clips/${id}`)).arrayBuffer());
  const buffer = context.createBuffer(1, samples.length, REPLAY_PLAYBACK_RATE);
  buffer.copyToChannel(samples, 0);
  return buffer;
}

async function runReplay(config: ReplayConfig): Promise<ReplayModelResult> {
  await installModel(config.modelUrl, VOICE_MODEL);
  await installModel(config.vadModelUrl, VOICE_VAD_MODEL);
  compiled ??= WebAssembly.compileStreaming(fetch('/whisper-wasm.wasm'));
  const playback = new AudioContext({ sampleRate: REPLAY_PLAYBACK_RATE });
  await playback.resume();

  let phase: VoicePhase = 'checking';
  let failure: string | null = null;
  const waiters: Waiter[] = [];
  let destination: MediaStreamAudioDestinationNode | null = null;
  let onFinal: ((text: string) => void) | null = null;
  let partialTimes: number[] = [];

  function settle(): void {
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      if (waiter === undefined || !(waiter.until(phase) || failure !== null)) continue;
      waiters.splice(index, 1);
      waiter.resolve();
    }
  }
  const reach = (until: (next: VoicePhase) => boolean): Promise<void> =>
    new Promise((resolve) => {
      waiters.push({ until, resolve });
      settle();
    });

  const controller: VoiceController = createVoiceController({
    environment: {
      getUserMedia: async () => {
        destination = playback.createMediaStreamDestination();
        return destination.stream;
      },
      createCaptureGraph: (onMessage) =>
        createBrowserCaptureGraph('/voice-capture-worklet.js', onMessage),
      createWorker: () => new Worker('/voice-worker.js', { type: 'module', name: 'voice' }),
      compileWhisper: () => compiled ?? Promise.reject(new Error('not compiled')),
      modelInstalled: async () => true,
      settings: () => config.settings,
    },
    onPhase(next) {
      phase = next;
      settle();
    },
    onPartial(text) {
      if (text.length > 0) partialTimes.push(performance.now());
    },
    onFinal(text) {
      onFinal?.(text);
    },
    onFailure(reason) {
      failure = reason;
      settle();
    },
    terminalMode: () => (config.mode === 'command' ? TERMINAL_MODE_PREDICTION_SAFE : 0),
    screenText: async () => config.vocabulary,
  });

  const clips: ReplayClipResult[] = [];
  const loadStart = performance.now();
  controller.attach();
  await reach((next) => next === 'idle');
  const loadMs = performance.now() - loadStart;

  for (const id of config.clips) {
    if (failure !== null) break;
    const buffer = await clipBuffer(playback, id);
    partialTimes = [];
    const final = new Promise<string>((resolve) => {
      onFinal = resolve;
    });
    controller.begin();
    // The stream is silent until the recording starts, as a microphone is
    // before the user speaks; speech starts once audio is arriving.
    await reach((next) => next === 'listening');
    const source = playback.createBufferSource();
    source.buffer = buffer;
    if (destination !== null) source.connect(destination);
    const ended = new Promise<void>((resolve) => {
      source.onended = () => resolve();
    });
    const audioStart = performance.now();
    source.start();
    await ended;
    if (config.releaseTailMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, config.releaseTailMs));
    }
    const releasedAt = performance.now();
    controller.commit();
    const text = await Promise.race([final, reach(() => false).then(() => '')]);
    const finalAt = performance.now();
    const gaps: number[] = [];
    for (let index = 1; index < partialTimes.length; index += 1) {
      gaps.push((partialTimes[index] ?? 0) - (partialTimes[index - 1] ?? 0));
    }
    clips.push({
      id,
      text,
      audioMs: buffer.duration * 1000,
      releaseToFinalMs: finalAt - releasedAt,
      partials: partialTimes.length,
      firstPartialMs: partialTimes[0] === undefined ? null : partialTimes[0] - audioStart,
      partialGapsMs: gaps,
    });
    await reach((next) => next === 'idle');
  }

  controller.destroy();
  await playback.close();
  const root = await navigator.storage.getDirectory();
  for (const model of [VOICE_MODEL, VOICE_VAD_MODEL]) {
    // `runReplay` installed it first.
    await root.removeEntry(model.file);
  }
  return { loadMs, clips, failure };
}

declare global {
  interface Window {
    runReplay(config: ReplayConfig): Promise<ReplayModelResult>;
  }
}

window.runReplay = runReplay;
