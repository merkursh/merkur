/**
 * The voice replay harness's page (`scripts/run-voice-replay.ts` bundles and
 * serves it). It runs Merkur's own voice controller, capture worklet and voice
 * worker, with one substitution: the microphone is a MediaStream playing a
 * recorded utterance. The press is `begin()`, the release is `commit()` when
 * the recording ends, and the latencies reported are release to the first
 * inserted text (what the partials fixed, inserted by the commit itself) and
 * release to the whole transcript, through every production piece in between.
 */

import { TERMINAL_MODE_PREDICTION_SAFE } from '@merkur/shared';
import {
  VOICE_RECOGNISERS,
  VOICE_VAD_MODEL,
  type VoiceEngine,
  type VoiceModel,
  type VoiceTier,
} from '@merkur/whisper-wasm/model';
import { hasRelaxedSimd } from '@merkur/whisper-wasm/streaming';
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
  /** URL of the candidate model, written into the context's OPFS under the tier's shipped name. */
  readonly modelUrl: string;
  /** The tier the candidate stands in for, whose engine runs it. */
  readonly tier: VoiceTier;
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
  /** Release to the first inserted text; null when nothing was inserted. */
  readonly releaseToFirstTextMs: number | null;
  /** Release to the whole transcript inserted. */
  readonly releaseToFinalMs: number;
  /** Share of the transcript's characters inserted by the commit itself. */
  readonly fixedShare: number;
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

const compiled = new Map<VoiceEngine, Promise<WebAssembly.Module>>();

function compileEngine(engine: VoiceEngine): Promise<WebAssembly.Module> {
  let module = compiled.get(engine);
  if (module === undefined) {
    // As `voice-browser.ts`: the build this browser runs, which the worker takes the script of.
    const name = engine === 'streaming' && hasRelaxedSimd() ? 'streaming-relaxed' : engine;
    module = WebAssembly.compileStreaming(fetch(`/${name}-wasm.wasm`));
    compiled.set(engine, module);
  }
  return module;
}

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
  const recogniser = VOICE_RECOGNISERS[config.tier];
  await installModel(config.modelUrl, recogniser);
  await installModel(config.vadModelUrl, VOICE_VAD_MODEL);
  const playback = new AudioContext({ sampleRate: REPLAY_PLAYBACK_RATE });
  await playback.resume();

  let phase: VoicePhase = 'checking';
  let failure: string | null = null;
  const waiters: Waiter[] = [];
  let destination: MediaStreamAudioDestinationNode | null = null;
  let inserts: Array<{ readonly at: number; readonly text: string }> = [];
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
      compileEngine,
      installedTier: async () => config.tier,
      settings: () => config.settings,
    },
    onPhase(next) {
      phase = next;
      settle();
    },
    onTranscript(transcript) {
      if (transcript !== null) partialTimes.push(performance.now());
    },
    onInsert(text) {
      inserts.push({ at: performance.now(), text });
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
    inserts = [];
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
    const atCommit = inserts.map((insert) => insert.text).join('');
    // Every piece is inserted before the controller rests.
    await reach((next) => next !== 'transcribing');
    const finalAt = performance.now();
    const text = inserts.map((insert) => insert.text).join('');
    const first = inserts[0];
    const gaps: number[] = [];
    for (let index = 1; index < partialTimes.length; index += 1) {
      gaps.push((partialTimes[index] ?? 0) - (partialTimes[index - 1] ?? 0));
    }
    clips.push({
      id,
      text,
      audioMs: buffer.duration * 1000,
      releaseToFirstTextMs: first === undefined ? null : first.at - releasedAt,
      releaseToFinalMs: finalAt - releasedAt,
      fixedShare: text.length === 0 ? 0 : atCommit.length / text.length,
      partials: partialTimes.length,
      firstPartialMs: partialTimes[0] === undefined ? null : partialTimes[0] - audioStart,
      partialGapsMs: gaps,
    });
    await reach((next) => next === 'idle');
  }

  controller.destroy();
  await playback.close();
  return { loadMs, clips, failure };
}

declare global {
  interface Window {
    runReplay(config: ReplayConfig): Promise<ReplayModelResult>;
  }
}

window.runReplay = runReplay;
