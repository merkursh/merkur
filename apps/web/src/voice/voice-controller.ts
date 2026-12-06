/**
 * Voice input's main-thread owner: the microphone, the capture graph, the
 * voice worker and the utterance lifetime.
 *
 * - The microphone is open only while recording. `getUserMedia` runs on the
 *   press and its tracks stop when the utterance ends or is cancelled, so the
 *   operating system's microphone indicator means exactly "Merkur is
 *   listening". The AudioContext and the worklet module stay loaded,
 *   suspended between utterances.
 * - "Listening" is shown on the worklet's first quantum, the real signal that
 *   audio is arriving, not when permission resolves.
 * - The end of an utterance is exact: the worklet ends it after the quantum it
 *   is rendering when the commit arrives.
 * - The voice worker exists while the keyboard is visible and the model is
 *   installed (`attach` / `detach`); capture never waits for it, because the
 *   samples are in a channel neither of them owns.
 */

import {
  cancelUtterance,
  captureLevel,
  createPcmChannel,
  openUtterance,
  type PcmChannel,
} from './pcm-channel';
import {
  type CaptureToMain,
  type MainToCapture,
  VOICE_CAPTURE_PROCESSOR,
} from './voice-capture-protocol';
import { type DictationMode, dictationMode, dictationPrompt } from './voice-text';
import type {
  MainToVoiceWorker,
  VoiceWorkerSettings,
  VoiceWorkerToMain,
} from './voice-worker-protocol';

export type VoicePhase =
  /** No model on this device: a press offers the download. */
  | 'no-model'
  /** The model is loading into the voice worker; a press still records. */
  | 'loading'
  | 'idle'
  /** Pressed; the microphone is opening. */
  | 'opening'
  | 'listening'
  /** Committed; the final decode is running. */
  | 'transcribing';

export type VoiceFailure = 'permission' | 'device' | 'model' | 'decode';

/** The Web Audio half, behind the one surface the controller uses. */
export interface CaptureGraph {
  send(message: MainToCapture): void;
  /** Connect a microphone stream to the worklet; returns its disconnect. */
  connect(stream: MediaStream): () => void;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  close(): Promise<void>;
}

export interface VoiceEnvironment {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  createCaptureGraph(onMessage: (message: CaptureToMain) => void): Promise<CaptureGraph>;
  createWorker(): Worker;
  compileWhisper(): Promise<WebAssembly.Module>;
  modelInstalled(): Promise<boolean>;
  settings(): VoiceWorkerSettings;
}

export interface VoiceControllerOptions {
  readonly environment: VoiceEnvironment;
  onPhase(phase: VoicePhase): void;
  /** The running hypothesis, for the preedit; empty clears it. */
  onPartial(text: string): void;
  /** The committed transcript, in the mode chosen when the utterance opened. */
  onFinal(text: string, mode: DictationMode): void;
  onFailure(failure: VoiceFailure): void;
  /** The daemon's terminal mode bits, read when an utterance opens. */
  terminalMode(): number;
  /**
   * Visible screen text, the command-mode vocabulary. Asked for only in
   * command mode; capture does not wait for it, the decoder does.
   */
  screenText(): Promise<string>;
}

export interface VoiceController {
  phase(): VoicePhase;
  /** The keyboard is visible: load the model if it is installed. */
  attach(): void;
  /** The keyboard hid or the page was hidden: discard any utterance, free the model. */
  detach(): void;
  /** Recheck the model after a download or a removal. */
  refreshModel(): void;
  begin(): void;
  commit(): void;
  cancel(): void;
  /** Mode of the latest utterance, for the voice layer's label. */
  mode(): DictationMode;
  /** Peak level of the latest quantum in [0, 1], for the meter. */
  level(): number;
  destroy(): void;
}

/** Microphone processing off: Whisper was trained on unprocessed speech. */
export const VOICE_MICROPHONE_CONSTRAINTS: MediaStreamConstraints = {
  audio: {
    channelCount: 1,
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  },
};

export function createVoiceController(options: VoiceControllerOptions): VoiceController {
  const { environment } = options;
  const channel: PcmChannel = createPcmChannel();
  let phase: VoicePhase = 'no-model';
  let attached = false;
  let destroyed = false;
  let worker: Worker | null = null;
  let workerReady = false;
  /** Bumped on every attach/detach, so a late async step of an old one does nothing. */
  let generation = 0;

  let graph: Promise<CaptureGraph> | null = null;
  let resolvedGraph: CaptureGraph | null = null;
  let stream: MediaStream | null = null;
  let disconnect: (() => void) | null = null;

  /** The utterance being recorded or transcribed; 0 when none. */
  let utterance = 0;
  let utteranceMode: DictationMode = 'prose';
  let commitRequested = false;

  function setPhase(next: VoicePhase): void {
    if (phase === next) return;
    phase = next;
    options.onPhase(next);
  }

  function restingPhase(): VoicePhase {
    if (worker === null) return 'no-model';
    return workerReady ? 'idle' : 'loading';
  }

  function releaseMicrophone(): void {
    disconnect?.();
    disconnect = null;
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = null;
    void resolvedGraph?.suspend().catch(() => {});
  }

  function finishUtterance(): void {
    utterance = 0;
    commitRequested = false;
    releaseMicrophone();
    setPhase(restingPhase());
  }

  function ensureGraph(): Promise<CaptureGraph> {
    if (graph !== null) return graph;
    const created = environment.createCaptureGraph(onCapture).then((ready) => {
      resolvedGraph = ready;
      ready.send({ kind: 'channel', buffer: channel.buffer });
      return ready;
    });
    graph = created;
    created.catch(() => {
      if (graph === created) graph = null;
    });
    return created;
  }

  function onCapture(message: CaptureToMain): void {
    if (message.utterance !== utterance) return;
    if (message.kind === 'first-sample') {
      if (phase === 'opening') setPhase('listening');
      return;
    }
    // Every sample is in the channel; the microphone can go.
    releaseMicrophone();
  }

  function onWorker(message: VoiceWorkerToMain): void {
    if (message.kind === 'ready') {
      workerReady = true;
      if (phase === 'loading') setPhase('idle');
      return;
    }
    if (message.kind === 'failed') {
      stopWorker();
      if (utterance !== 0) {
        cancelUtterance(channel);
        options.onPartial('');
        finishUtterance();
      } else setPhase(restingPhase());
      options.onFailure(message.reason);
      return;
    }
    if (message.utterance !== utterance) return;
    if (message.kind === 'partial') {
      if (!commitRequested) options.onPartial(message.text);
      return;
    }
    options.onPartial('');
    const mode = utteranceMode;
    finishUtterance();
    options.onFinal(message.text, mode);
  }

  function stopWorker(): void {
    worker?.terminate();
    worker = null;
    workerReady = false;
  }

  function startWorker(): void {
    const owner = ++generation;
    void environment
      .modelInstalled()
      .then(async (installed) => {
        if (owner !== generation || destroyed) return;
        if (!installed) {
          stopWorker();
          if (utterance === 0) setPhase('no-model');
          return;
        }
        if (worker !== null) return;
        const module = await environment.compileWhisper();
        if (owner !== generation || destroyed || worker !== null) return;
        const created = environment.createWorker();
        created.onmessage = (event: MessageEvent<VoiceWorkerToMain>) => onWorker(event.data);
        created.onerror = () => onWorker({ kind: 'failed', reason: 'model' });
        worker = created;
        workerReady = false;
        const init: MainToVoiceWorker = {
          kind: 'init',
          channel: channel.buffer,
          module,
          settings: environment.settings(),
        };
        created.postMessage(init);
        if (utterance === 0) setPhase('loading');
      })
      .catch(() => {
        if (owner === generation) options.onFailure('model');
      });
  }

  function cancel(): void {
    if (utterance === 0) return;
    cancelUtterance(channel);
    options.onPartial('');
    finishUtterance();
  }

  return {
    phase: () => phase,
    mode: () => utteranceMode,
    level: () => (phase === 'listening' ? captureLevel(channel) : 0),

    attach() {
      if (destroyed) return;
      attached = true;
      startWorker();
    },

    detach() {
      attached = false;
      generation += 1;
      cancel();
      stopWorker();
      setPhase('no-model');
    },

    refreshModel() {
      if (!attached || destroyed) return;
      stopWorker();
      startWorker();
    },

    begin() {
      if (destroyed || utterance !== 0 || worker === null) return;
      const id = openUtterance(channel);
      utterance = id;
      commitRequested = false;
      const mode = dictationMode(options.terminalMode());
      utteranceMode = mode;
      const target = worker;
      const sendPrompt = (screen: string): void => {
        // A worker replaced since is told nothing: it never saw this utterance.
        if (worker !== target) return;
        const prompt: MainToVoiceWorker = {
          kind: 'prompt',
          utterance: id,
          prompt: dictationPrompt(mode, screen),
        };
        target.postMessage(prompt);
      };
      if (mode === 'command') {
        void options.screenText().then(sendPrompt, () => sendPrompt(''));
      } else sendPrompt('');
      setPhase('opening');

      // The microphone request starts inside the press's activation, alongside
      // the graph (usually already built) and its resume.
      const media = environment.getUserMedia(VOICE_MICROPHONE_CONSTRAINTS);
      media.catch(() => {});
      void ensureGraph()
        .then(async (capture) => {
          await capture.resume();
          const opened = await media;
          if (utterance !== id) {
            for (const track of opened.getTracks()) track.stop();
            return;
          }
          stream = opened;
          disconnect = capture.connect(opened);
          if (commitRequested) capture.send({ kind: 'stop' });
        })
        .catch((error: unknown) => {
          if (utterance !== id) return;
          cancelUtterance(channel);
          finishUtterance();
          options.onFailure(
            error instanceof DOMException && error.name === 'NotAllowedError'
              ? 'permission'
              : 'device',
          );
        });
    },

    commit() {
      if (utterance === 0 || commitRequested) return;
      commitRequested = true;
      options.onPartial('');
      setPhase('transcribing');
      // Before the microphone connected there is nothing to end yet; the
      // connection step sends the stop itself.
      if (disconnect !== null) resolvedGraph?.send({ kind: 'stop' });
    },

    cancel,

    destroy() {
      destroyed = true;
      generation += 1;
      cancel();
      stopWorker();
      void resolvedGraph?.close().catch(() => {});
      resolvedGraph = null;
      graph = null;
    },
  };
}

/** The browser's capture graph: one AudioContext and the capture worklet. */
export async function createBrowserCaptureGraph(
  workletModuleUrl: string,
  onMessage: (message: CaptureToMain) => void,
): Promise<CaptureGraph> {
  const context = new AudioContext({ latencyHint: 'interactive' });
  try {
    await context.audioWorklet.addModule(workletModuleUrl);
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
  // One output connected to the destination, silent, so every engine pulls the
  // node: a node with no outputs is not rendered everywhere.
  const node = new AudioWorkletNode(context, VOICE_CAPTURE_PROCESSOR, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: 'explicit',
  });
  node.connect(context.destination);
  node.port.onmessage = (event: MessageEvent<CaptureToMain>) => onMessage(event.data);
  return {
    send: (message) => node.port.postMessage(message),
    connect(stream) {
      const source = context.createMediaStreamSource(stream);
      source.connect(node);
      return () => source.disconnect();
    },
    resume: () => context.resume(),
    suspend: () => context.suspend(),
    close: () => context.close(),
  };
}
