/**
 * Voice input's main-thread owner: the microphone, the capture graph, the
 * voice worker and the utterance lifetime.
 *
 * - The microphone is open only while recording. `getUserMedia` runs on the
 *   press and its tracks stop when the utterance ends or is cancelled, so the
 *   operating system's microphone indicator means exactly "Merkur is
 *   listening". The stream is the controller's from the moment it is granted,
 *   so whatever ends the utterance stops it. The AudioContext and the worklet
 *   module stay loaded, suspended between utterances.
 * - "Listening" is shown on the worklet's first quantum, the real signal that
 *   audio is arriving, not when permission resolves.
 * - The end of an utterance is exact: the worklet ends it after the quantum it
 *   is rendering when the commit arrives. The stop names its utterance, so a
 *   stop still queued for one that was cancelled cannot end the next.
 * - A commit inserts at once the text the partials have fixed (the decoder's
 *   local agreement), and the final then inserts the rest: the fixed text
 *   only grows, so the rest is the final's fixed text past what was inserted,
 *   and the tail decoded after it. Nothing is inserted before the commit.
 * - Whether the models are installed is checked on every attach. Until that
 *   check answers the phase is `checking`, and neither the download offer nor
 *   the microphone is right for a press, so the dictation holds it.
 * - The voice worker exists while the keyboard is visible and the models are
 *   installed (`attach` / `detach`); capture never waits for it, because the
 *   samples are in a channel neither of them owns. An utterance's prompt is
 *   held until the worker that will decode it exists. Replacing or losing the
 *   worker cancels the utterance it was decoding, so no utterance ever waits
 *   on a worker that will not answer it.
 */

import {
  VOICE_RECOGNISERS,
  type VoiceRecogniser,
  type VoiceTier,
} from '@merkur/whisper-wasm/model';
import {
  cancelUtterance,
  createPcmChannel,
  openUtterance,
  type PcmChannel,
  takeCaptureLevel,
} from './pcm-channel';
import {
  type CaptureToMain,
  type MainToCapture,
  VOICE_CAPTURE_PROCESSOR,
} from './voice-capture-protocol';
import {
  type DictationMode,
  dictationMode,
  dictationPrompt,
  sanitizeDictation,
} from './voice-text';
import type {
  MainToVoiceWorker,
  PartialTranscript,
  VoiceWorkerSettings,
  VoiceWorkerToMain,
} from './voice-worker-protocol';

export type VoicePhase =
  /** Whether the models are on this device is not known yet: before attach, and until the check answers. */
  | 'checking'
  /** No model on this device: a press offers the download. */
  | 'no-model'
  /** The voice worker failed or could not start; a press starts it again. */
  | 'failed'
  /** The models are installed and loading into the voice worker; a press records. */
  | 'loading'
  | 'idle'
  /** Pressed; the microphone is opening. */
  | 'opening'
  | 'listening'
  /** Committed; the final decode is running. */
  | 'transcribing';

export type VoiceFailure = 'permission' | 'device' | 'lost' | 'model' | 'gpu' | 'decode';

/** A microphone stream as the controller holds it: it stops the tracks when it lets go. */
export interface MicrophoneStream {
  getTracks(): readonly { stop(): void }[];
}

/** The Web Audio half, behind the one surface the controller uses. */
export interface CaptureGraph<Stream extends MicrophoneStream = MediaStream> {
  send(message: MainToCapture): void;
  /**
   * Connect a microphone stream to the worklet; returns its disconnect.
   * `onLost` runs if the stream ends on its own: the microphone was unplugged
   * or its permission revoked.
   */
  connect(stream: Stream, onLost: () => void): () => void;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  close(): Promise<void>;
}

/** The voice worker as the controller drives it. */
export interface VoiceWorkerPort {
  onmessage: ((event: MessageEvent<VoiceWorkerToMain>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: MainToVoiceWorker): void;
  terminate(): void;
}

export interface VoiceEnvironment<Stream extends MicrophoneStream = MediaStream> {
  getUserMedia(constraints: MediaStreamConstraints): Promise<Stream>;
  /** Built running: it is asked for inside the press that needs it. */
  createCaptureGraph(onMessage: (message: CaptureToMain) => void): Promise<CaptureGraph<Stream>>;
  createWorker(): VoiceWorkerPort;
  /** The module that runs a backend's recognisers. */
  compileWhisper(backend: VoiceRecogniser['backend']): Promise<WebAssembly.Module>;
  /** Always answers; a device that cannot hold the models has none (null). */
  installedTier(): Promise<VoiceTier | null>;
  settings(): VoiceWorkerSettings;
}

export interface VoiceControllerOptions<Stream extends MicrophoneStream = MediaStream> {
  readonly environment: VoiceEnvironment<Stream>;
  onPhase(phase: VoicePhase): void;
  /** The running hypothesis; null when no utterance shows one. */
  onTranscript(transcript: PartialTranscript | null): void;
  /**
   * Committed text, sanitised, in the mode chosen when the utterance opened.
   * An utterance inserts in up to two pieces, at the commit and at the final;
   * the second starts with the space that joins it to the first.
   */
  onInsert(text: string, mode: DictationMode): void;
  /** An utterance was lost, and why; a failure with none running is only a phase. */
  onFailure(failure: VoiceFailure): void;
  /** The daemon's terminal mode bits, read when an utterance opens. */
  terminalMode(): number;
  /**
   * Visible screen text, the utterance's vocabulary in either mode. Capture
   * does not wait for it, the decoder does.
   */
  screenText(): Promise<string>;
}

export interface VoiceController {
  phase(): VoicePhase;
  /** The keyboard is visible: check the models, and load them if they are installed. */
  attach(): void;
  /** The keyboard hid or the page was hidden: discard any utterance, free the model. */
  detach(): void;
  /** Check the models again, after a download or a failure; discards any utterance. */
  refreshModel(): void;
  begin(): void;
  commit(): void;
  cancel(): void;
  /** The loudest peak in [0, 1] since the last call, for the meter; 0 unless listening. */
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

/** What the last check found about the models; `checking` until it answers. */
type ModelState = 'checking' | 'absent' | 'present' | 'failed';

function stopTracks(stream: MicrophoneStream): void {
  for (const track of stream.getTracks()) track.stop();
}

export function createVoiceController<Stream extends MicrophoneStream>(
  options: VoiceControllerOptions<Stream>,
): VoiceController {
  const { environment } = options;
  const channel: PcmChannel = createPcmChannel();
  let phase: VoicePhase = 'checking';
  let model: ModelState = 'checking';
  let attached = false;
  let destroyed = false;
  let worker: VoiceWorkerPort | null = null;
  let workerReady = false;
  /** Bumped on every check, detach and destroy, so a late async step of an old one does nothing. */
  let generation = 0;

  let graph: Promise<CaptureGraph<Stream>> | null = null;
  let resolvedGraph: CaptureGraph<Stream> | null = null;
  let stream: Stream | null = null;
  let disconnect: (() => void) | null = null;

  /** The utterance being recorded or transcribed; 0 when none. */
  let utterance = 0;
  let utteranceMode: DictationMode = 'prose';
  let commitRequested = false;
  /** The latest partial's fixed text, raw. */
  let fixedSeen = '';
  /** How much of the fixed text the commit inserted, in UTF-16 units of the raw text. */
  let fixedInserted = 0;
  /** Something of this utterance has been inserted: the next piece is joined by a space. */
  let inserted = false;
  /** The open utterance's prompt, while the worker that will decode it is still being created. */
  let heldPrompt: MainToVoiceWorker | null = null;

  function setPhase(next: VoicePhase): void {
    if (phase === next) return;
    phase = next;
    options.onPhase(next);
  }

  function restingPhase(): VoicePhase {
    if (model === 'present') return workerReady ? 'idle' : 'loading';
    if (model === 'absent') return 'no-model';
    return model;
  }

  function releaseMicrophone(): void {
    disconnect?.();
    disconnect = null;
    if (stream !== null) stopTracks(stream);
    stream = null;
    // Only `destroy` closes the graph, and it lets go of it first.
    void resolvedGraph?.suspend();
  }

  function finishUtterance(): void {
    utterance = 0;
    commitRequested = false;
    fixedSeen = '';
    fixedInserted = 0;
    inserted = false;
    heldPrompt = null;
    options.onTranscript(null);
    releaseMicrophone();
    setPhase(restingPhase());
  }

  function cancel(): void {
    if (utterance === 0) return;
    cancelUtterance(channel);
    finishUtterance();
  }

  function insert(raw: string): void {
    const clean = sanitizeDictation(raw);
    // Nothing heard is nothing inserted.
    if (clean.length === 0) return;
    options.onInsert(inserted ? ` ${clean}` : clean, utteranceMode);
    inserted = true;
  }

  /** The utterance is committed: what the partials fixed goes in now, the rest with the final. */
  function committed(): void {
    commitRequested = true;
    setPhase('transcribing');
    insert(fixedSeen);
    fixedInserted = fixedSeen.length;
  }

  /** The utterance cannot go on: it is discarded and the reason reported. */
  function lose(id: number, failure: VoiceFailure): void {
    if (utterance !== id) return;
    cancel();
    options.onFailure(failure);
  }

  function ensureGraph(): Promise<CaptureGraph<Stream>> {
    if (graph !== null) return graph;
    const created = environment.createCaptureGraph(onCapture).then((ready) => {
      if (destroyed) {
        // Torn down while it was being built: nothing will ever close it but this.
        void ready.close();
        throw new Error('The voice controller was destroyed while its capture graph was built');
      }
      resolvedGraph = ready;
      ready.send({ kind: 'channel', buffer: channel.buffer });
      // Built running for the press that asked for it; if that utterance has
      // already ended, there is nothing to hear.
      if (utterance === 0) void ready.suspend();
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
    // The ring filled a whole ring ahead of the decoder and ended the
    // utterance itself (`appendSamples`): from here it is a commit.
    if (!commitRequested) committed();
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
      fail(message.reason);
      return;
    }
    if (message.utterance !== utterance) return;
    if (message.kind === 'partial') {
      // After the commit the inserted text is settled; a partial that finished
      // meanwhile changes nothing the final will not.
      if (commitRequested) return;
      fixedSeen = message.transcript.fixed;
      options.onTranscript(message.transcript);
      return;
    }
    // The final's fixed text extends the one inserted at the commit.
    insert(message.fixed.slice(fixedInserted) + message.tail);
    finishUtterance();
  }

  function stopWorker(): void {
    worker?.terminate();
    worker = null;
    workerReady = false;
  }

  /**
   * The worker is gone: whatever was being said is discarded, and a press
   * starts it again. The reason is reported only to someone dictating: the
   * worker also starts whenever the keyboard shows, and typing did not ask
   * for voice input. A later press meets the failure again if it persists.
   */
  function fail(reason: VoiceFailure): void {
    const dictating = utterance !== 0;
    stopWorker();
    model = 'failed';
    cancel();
    setPhase('failed');
    if (dictating) options.onFailure(reason);
  }

  function startWorker(tier: VoiceTier, module: WebAssembly.Module): void {
    const created = environment.createWorker();
    // A worker replaced since speaks for nothing: its utterance was cancelled with it.
    created.onmessage = (event: MessageEvent<VoiceWorkerToMain>) => {
      if (worker === created) onWorker(event.data);
    };
    created.onerror = () => {
      if (worker === created) fail('model');
    };
    worker = created;
    workerReady = false;
    const init: MainToVoiceWorker = {
      kind: 'init',
      channel: channel.buffer,
      tier,
      module,
      settings: environment.settings(),
    };
    created.postMessage(init);
    if (heldPrompt !== null) created.postMessage(heldPrompt);
    heldPrompt = null;
  }

  async function checkModel(): Promise<void> {
    const owner = ++generation;
    const current = (): boolean => owner === generation && !destroyed;
    model = 'checking';
    setPhase('checking');
    try {
      const installed = await environment.installedTier();
      if (!current()) return;
      if (installed === null) {
        model = 'absent';
        setPhase('no-model');
        return;
      }
      model = 'present';
      // A press records from here: capture does not wait for the worker.
      setPhase('loading');
      const module = await environment.compileWhisper(VOICE_RECOGNISERS[installed].backend);
      if (!current()) return;
      startWorker(installed, module);
    } catch {
      if (current()) fail('model');
    }
  }

  /**
   * Feeds the microphone to the running graph. The stream is held from the
   * grant, so a cancel while the graph is still resuming stops its tracks; a
   * graph that failed is settled into a value first, so neither rejection goes
   * unhandled while the other is awaited.
   */
  async function connectMicrophone(
    id: number,
    resumed: Promise<CaptureGraph<Stream>>,
    media: Promise<Stream>,
  ): Promise<void> {
    const ready = resumed.then(
      (capture) => capture,
      () => null,
    );
    let granted: Stream;
    try {
      granted = await media;
    } catch (error) {
      // getUserMedia refuses with a DOMException, a denial as `NotAllowedError`.
      const denied = error instanceof DOMException && error.name === 'NotAllowedError';
      lose(id, denied ? 'permission' : 'device');
      return;
    }
    if (utterance !== id) {
      stopTracks(granted);
      return;
    }
    stream = granted;
    const capture = await ready;
    // Whatever ended the utterance meanwhile has already stopped the stream.
    if (utterance !== id) return;
    if (capture === null) {
      lose(id, 'device');
      return;
    }
    try {
      disconnect = capture.connect(granted, () => {
        // After a commit the worklet ends the utterance on its own; before it,
        // the rest of what was said is gone.
        if (!commitRequested) lose(id, 'lost');
      });
    } catch {
      lose(id, 'device');
      return;
    }
    if (commitRequested) capture.send({ kind: 'stop', utterance: id });
  }

  return {
    phase: () => phase,
    level: () => (phase === 'listening' ? takeCaptureLevel(channel) : 0),

    attach() {
      if (destroyed || attached) return;
      attached = true;
      void checkModel();
    },

    detach() {
      attached = false;
      generation += 1;
      cancel();
      stopWorker();
      model = 'checking';
      setPhase('checking');
    },

    refreshModel() {
      if (!attached || destroyed) return;
      cancel();
      stopWorker();
      void checkModel();
    },

    begin() {
      if (destroyed || !attached || utterance !== 0 || model !== 'present') return;
      const id = openUtterance(channel);
      utterance = id;
      commitRequested = false;
      heldPrompt = null;
      const mode = dictationMode(options.terminalMode());
      utteranceMode = mode;
      const sendPrompt = (screen: string): void => {
        // An utterance that has ended since is owed nothing.
        if (utterance !== id) return;
        const prompt: MainToVoiceWorker = {
          kind: 'prompt',
          utterance: id,
          prompt: dictationPrompt(mode, screen),
        };
        if (worker === null) heldPrompt = prompt;
        else worker.postMessage(prompt);
      };
      void options.screenText().then(sendPrompt, () => sendPrompt(''));
      setPhase('opening');

      // The microphone request and the graph's resume both start inside the
      // press's activation: WebKit resumes a suspended AudioContext only from
      // user activation, and a first graph is built running for the same reason.
      const media = environment.getUserMedia(VOICE_MICROPHONE_CONSTRAINTS);
      const built = resolvedGraph;
      const resumed = built !== null ? built.resume().then(() => built) : ensureGraph();
      void connectMicrophone(id, resumed, media);
    },

    commit() {
      if (utterance === 0 || commitRequested) return;
      // The stop goes first, so the utterance ends at the quantum being
      // rendered now. Before the microphone connected there is nothing to end
      // yet; the connection step sends the stop itself.
      if (disconnect !== null) resolvedGraph?.send({ kind: 'stop', utterance });
      committed();
    },

    cancel,

    destroy() {
      destroyed = true;
      generation += 1;
      cancel();
      stopWorker();
      // A graph still being built closes itself when it resolves (`ensureGraph`).
      void resolvedGraph?.close();
      resolvedGraph = null;
      graph = null;
    },
  };
}

/**
 * The browser's capture graph: one AudioContext and the capture worklet. The
 * context is created and resumed before the module load, which ends the task
 * of the press that asked for it: WebKit lets an AudioContext start only from
 * user activation.
 */
export async function createBrowserCaptureGraph(
  workletModuleUrl: string,
  onMessage: (message: CaptureToMain) => void,
): Promise<CaptureGraph> {
  const context = new AudioContext({ latencyHint: 'interactive' });
  void context.resume();
  try {
    await context.audioWorklet.addModule(workletModuleUrl);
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
      connect(stream, onLost) {
        const source = context.createMediaStreamSource(stream);
        source.connect(node);
        const tracks = stream.getAudioTracks();
        for (const track of tracks) track.addEventListener('ended', onLost);
        return () => {
          for (const track of tracks) track.removeEventListener('ended', onLost);
          source.disconnect();
        };
      },
      resume: () => context.resume(),
      suspend: () => context.suspend(),
      close: () => context.close(),
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}
