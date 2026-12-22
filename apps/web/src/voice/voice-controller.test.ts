import { describe, expect, test } from 'bun:test';
import { TERMINAL_MODE_PREDICTION_SAFE } from '@merkur/shared';
import type { VoiceRecogniser, VoiceTier } from '@merkur/whisper-wasm/model';
import { pcmChannelFrom, snapshotUtterance, UTTERANCE_CANCELLED } from './pcm-channel';
import type { CaptureToMain, MainToCapture } from './voice-capture-protocol';
import {
  type CaptureGraph,
  createVoiceController,
  VOICE_MICROPHONE_CONSTRAINTS,
  type VoiceFailure,
  type VoicePhase,
  type VoiceWorkerPort,
} from './voice-controller';
import type { DictationMode } from './voice-text';
import type {
  MainToVoiceWorker,
  PartialTranscript,
  VoiceWorkerToMain,
} from './voice-worker-protocol';

class FakeWorker implements VoiceWorkerPort {
  readonly sent: MainToVoiceWorker[] = [];
  terminated = false;
  onmessage: ((event: MessageEvent<VoiceWorkerToMain>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage(message: MainToVoiceWorker): void {
    this.sent.push(message);
  }
  terminate(): void {
    this.terminated = true;
  }
  emit(message: VoiceWorkerToMain): void {
    this.onmessage?.(new MessageEvent('message', { data: message }));
  }
}

class FakeTrack {
  stopped = false;
  stop(): void {
    this.stopped = true;
  }
}

function fakeStream() {
  const track = new FakeTrack();
  return { stream: { getTracks: () => [track] }, track };
}

type FakeStream = ReturnType<typeof fakeStream>['stream'];

/** The smallest valid module: the magic number and the version. */
const EMPTY_MODULE = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

async function flush(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: Error) => void = () => {};
  const promise = new Promise<T>((settle, refuse) => {
    resolve = settle;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

interface HarnessOptions {
  installed?: VoiceTier | null;
  /** Answers the model check in place of `installed`. */
  modelCheck?: () => Promise<VoiceTier | null>;
  mode?: number;
  media?: () => Promise<FakeStream>;
  graph?: () => Promise<CaptureGraph<FakeStream>>;
  compile?: (backend: VoiceRecogniser['backend']) => Promise<WebAssembly.Module>;
}

function harness(options: HarnessOptions = {}) {
  const workers: FakeWorker[] = [];
  const graphSent: MainToCapture[] = [];
  const phases: VoicePhase[] = [];
  const transcripts: Array<PartialTranscript | null> = [];
  const finals: Array<{ text: string; mode: DictationMode }> = [];
  const failures: VoiceFailure[] = [];
  const media: ReturnType<typeof fakeStream>[] = [];
  const constraints: MediaStreamConstraints[] = [];
  const counts = { connected: 0, disconnected: 0, suspended: 0, resumed: 0, closed: 0 };
  let toMain: ((message: CaptureToMain) => void) | null = null;
  let lost: (() => void) | null = null;
  let installed = options.installed === undefined ? 'small' : options.installed;
  const compiled: Array<VoiceRecogniser['backend']> = [];

  const graph: CaptureGraph<FakeStream> = {
    send: (message) => graphSent.push(message),
    connect(_stream, onLost) {
      counts.connected += 1;
      lost = onLost;
      return () => {
        counts.disconnected += 1;
      };
    },
    resume: async () => {
      counts.resumed += 1;
    },
    suspend: async () => {
      counts.suspended += 1;
    },
    close: async () => {
      counts.closed += 1;
    },
  };

  const controller = createVoiceController({
    environment: {
      getUserMedia(requested) {
        constraints.push(requested);
        if (options.media !== undefined) return options.media();
        const created = fakeStream();
        media.push(created);
        return Promise.resolve(created.stream);
      },
      createCaptureGraph(onMessage) {
        toMain = onMessage;
        return options.graph?.() ?? Promise.resolve(graph);
      },
      createWorker() {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker;
      },
      compileWhisper(backend) {
        compiled.push(backend);
        return options.compile?.(backend) ?? Promise.resolve(new WebAssembly.Module(EMPTY_MODULE));
      },
      installedTier: options.modelCheck ?? (() => Promise.resolve(installed)),
      settings: () => ({ partialThreads: 2, finalThreads: 3, finalBeamSize: 1 }),
    },
    onPhase: (phase) => phases.push(phase),
    onTranscript: (transcript) => transcripts.push(transcript),
    onInsert: (text, mode) => finals.push({ text, mode }),
    onFailure: (failure) => failures.push(failure),
    terminalMode: () => options.mode ?? 0,
    screenText: () => Promise.resolve('README.md'),
  });

  return {
    controller,
    graph,
    workers,
    graphSent,
    phases,
    transcripts,
    finals,
    failures,
    media,
    constraints,
    counts,
    capture: (message: CaptureToMain) => toMain?.(message),
    loseMicrophone: () => lost?.(),
    compiled,
    setInstalled: (value: VoiceTier | null) => {
      installed = value;
    },
  };
}

async function attachedAndReady(h: ReturnType<typeof harness>): Promise<FakeWorker> {
  h.controller.attach();
  await flush();
  const worker = h.workers.at(-1);
  if (worker === undefined) throw new Error('no worker');
  worker.emit({ kind: 'ready' });
  return worker;
}

function lastUtterance(worker: FakeWorker): number {
  const prompt = worker.sent.filter((message) => message.kind === 'prompt').at(-1);
  if (prompt?.kind !== 'prompt') throw new Error('no prompt');
  return prompt.utterance;
}

function channelOf(worker: FakeWorker) {
  const init = worker.sent[0];
  if (init?.kind !== 'init') throw new Error('no init');
  return pcmChannelFrom(init.channel);
}

describe('voice controller', () => {
  test('until the model check answers it is checking, and a press records nothing', async () => {
    const check = deferred<VoiceTier | null>();
    const h = harness({ modelCheck: () => check.promise });
    h.controller.attach();
    expect(h.controller.phase()).toBe('checking');
    h.controller.begin();
    expect(h.constraints).toHaveLength(0);
    check.resolve('small');
    await flush();
    expect(h.controller.phase()).toBe('loading');
  });

  test('no model: no worker, and a press does nothing', async () => {
    const h = harness({ installed: null });
    h.controller.attach();
    await flush();
    expect(h.workers).toHaveLength(0);
    expect(h.controller.phase()).toBe('no-model');
    h.controller.begin();
    expect(h.constraints).toHaveLength(0);
  });

  test('attach loads the model; ready makes it idle', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    const init = worker.sent[0];
    expect(init?.kind === 'init' && init.tier).toBe('small');
    expect(h.compiled).toEqual(['cpu']);
    expect(h.phases).toEqual(['loading', 'idle']);
  });

  test('a GPU tier runs on the WebGPU module', async () => {
    const h = harness({ installed: 'large' });
    const worker = await attachedAndReady(h);
    const init = worker.sent[0];
    expect(init?.kind === 'init' && init.tier).toBe('large');
    expect(h.compiled).toEqual(['gpu']);
  });

  test('a GPU tier whose worker finds no GPU fails as gpu, not as a broken model', async () => {
    const h = harness({ installed: 'large' });
    h.controller.attach();
    await flush();
    h.controller.begin();
    h.workers.at(-1)?.emit({ kind: 'failed', reason: 'gpu' });
    expect(h.failures).toEqual(['gpu']);
    expect(h.controller.phase()).toBe('failed');
  });

  test('a press while the module still compiles records, and its prompt follows the init', async () => {
    const compiled = deferred<WebAssembly.Module>();
    const h = harness({ compile: () => compiled.promise });
    h.controller.attach();
    await flush();
    expect(h.controller.phase()).toBe('loading');
    expect(h.workers).toHaveLength(0);
    h.controller.begin();
    expect(h.constraints).toHaveLength(1);
    compiled.resolve(new WebAssembly.Module(EMPTY_MODULE));
    await flush();
    const worker = h.workers[0];
    expect(worker?.sent.map((message) => message.kind)).toEqual(['init', 'prompt']);
  });

  test('a press opens the microphone unprocessed and listens on the first sample', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    expect(h.constraints).toEqual([VOICE_MICROPHONE_CONSTRAINTS]);
    expect(h.graphSent[0]?.kind).toBe('channel');
    expect(h.counts.connected).toBe(1);
    expect(h.controller.phase()).toBe('opening');
    h.capture({ kind: 'first-sample', utterance: lastUtterance(worker) });
    expect(h.controller.phase()).toBe('listening');
  });

  test('a built graph is resumed inside the press, before anything is awaited', async () => {
    const h = harness();
    await attachedAndReady(h);
    h.controller.begin();
    await flush();
    h.controller.cancel();
    const resumedBefore = h.counts.resumed;
    h.controller.begin();
    expect(h.counts.resumed).toBe(resumedBefore + 1);
  });

  test('at a shell prompt the utterance is a command with screen vocabulary', async () => {
    const h = harness({ mode: TERMINAL_MODE_PREDICTION_SAFE });
    const worker = await attachedAndReady(h);
    h.controller.begin();
    // Capture opened without waiting for the screen; the prompt follows it.
    expect(h.constraints).toHaveLength(1);
    expect(worker.sent.some((message) => message.kind === 'prompt')).toBe(false);
    await flush();
    const prompt = worker.sent.at(-1);
    expect(prompt?.kind === 'prompt' && prompt.prompt.startsWith('README md\n')).toBe(true);
  });

  test('prose is prompted with the screen vocabulary alone', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    expect(h.constraints).toHaveLength(1);
    expect(worker.sent.some((message) => message.kind === 'prompt')).toBe(false);
    await flush();
    expect(worker.sent.at(-1)).toEqual({
      kind: 'prompt',
      utterance: lastUtterance(worker),
      prompt: 'README md',
    });
  });

  test('partials feed the transcript; a commit stops its own utterance and the final lands once', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    const id = lastUtterance(worker);
    const partial = { fixed: '', agreed: 'git', tentative: 'sta' };
    worker.emit({ kind: 'partial', utterance: id, transcript: partial });
    expect(h.transcripts).toEqual([partial]);
    h.controller.commit();
    expect(h.graphSent.at(-1)).toEqual({ kind: 'stop', utterance: id });
    expect(h.controller.phase()).toBe('transcribing');
    // Nothing was fixed, so the commit inserts nothing yet.
    expect(h.finals).toEqual([]);
    // A partial that raced the commit no longer reaches the transcript.
    worker.emit({ kind: 'partial', utterance: id, transcript: { ...partial, tentative: 'stat' } });
    h.capture({ kind: 'ended', utterance: id });
    expect(h.media[0]?.track.stopped).toBe(true);
    worker.emit({ kind: 'final', utterance: id, fixed: '', tail: ' git status' });
    expect(h.finals).toEqual([{ text: 'git status', mode: 'prose' }]);
    expect(h.transcripts).toEqual([partial, null]);
    expect(h.controller.phase()).toBe('idle');
  });

  test('a commit inserts the fixed text at once, and the final only what follows it', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    const id = lastUtterance(worker);
    worker.emit({
      kind: 'partial',
      utterance: id,
      transcript: { fixed: ' Hello there.', agreed: 'How', tentative: 'are' },
    });
    h.controller.commit();
    expect(h.finals).toEqual([{ text: 'Hello there.', mode: 'prose' }]);
    // The decoder fixed one more sentence before it saw the end; the final
    // carries it, and nothing is inserted twice.
    worker.emit({
      kind: 'final',
      utterance: id,
      fixed: ' Hello there. How are you?',
      tail: ' Fine.',
    });
    expect(h.finals).toEqual([
      { text: 'Hello there.', mode: 'prose' },
      { text: ' How are you? Fine.', mode: 'prose' },
    ]);
    expect(h.controller.phase()).toBe('idle');
  });

  test('inserted text is sanitized, and nothing heard inserts nothing', async () => {
    const h = harness({ mode: TERMINAL_MODE_PREDICTION_SAFE });
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    let id = lastUtterance(worker);
    worker.emit({
      kind: 'partial',
      utterance: id,
      transcript: { fixed: '  \n ', agreed: '', tentative: '' },
    });
    h.controller.commit();
    worker.emit({ kind: 'final', utterance: id, fixed: '  \n ', tail: ' \t' });
    expect(h.finals).toEqual([]);
    h.controller.begin();
    await flush();
    id = lastUtterance(worker);
    h.controller.commit();
    worker.emit({
      kind: 'final',
      utterance: id,
      fixed: '',
      tail: 'echo hi\r\nrm\u001b[201~ -rf /',
    });
    expect(h.finals).toEqual([{ text: 'echo hi rm[201~ -rf /', mode: 'command' }]);
  });

  test('a ring that fills ahead of the decoder ends the utterance as a commit would', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    const id = lastUtterance(worker);
    h.capture({ kind: 'first-sample', utterance: id });
    h.capture({ kind: 'ended', utterance: id });
    expect(h.controller.phase()).toBe('transcribing');
    expect(h.media[0]?.track.stopped).toBe(true);
    // The release that follows changes nothing, and the final lands.
    h.controller.commit();
    expect(h.graphSent.some((message) => message.kind === 'stop')).toBe(false);
    worker.emit({ kind: 'final', utterance: id, fixed: '', tail: ' a long one' });
    expect(h.finals).toEqual([{ text: 'a long one', mode: 'prose' }]);
  });

  test('a commit before the microphone connects ends the utterance once it does', async () => {
    const pending = deferred<FakeStream>();
    const h = harness({ media: () => pending.promise });
    const worker = await attachedAndReady(h);
    h.controller.begin();
    h.controller.commit();
    await flush();
    expect(h.graphSent.some((message) => message.kind === 'stop')).toBe(false);
    pending.resolve(fakeStream().stream);
    await flush();
    expect(h.graphSent.at(-1)).toEqual({ kind: 'stop', utterance: lastUtterance(worker) });
  });

  test('cancel discards the utterance, clears the transcript and closes the microphone', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    const id = lastUtterance(worker);
    h.controller.cancel();
    expect(h.transcripts.at(-1)).toBe(null);
    expect(h.media[0]?.track.stopped).toBe(true);
    expect(h.counts.disconnected).toBe(1);
    worker.emit({ kind: 'final', utterance: id, fixed: '', tail: ' too late' });
    expect(h.finals).toHaveLength(0);
    expect(h.controller.phase()).toBe('idle');
  });

  test('a microphone granted while the graph still resumes is stopped by a cancel', async () => {
    const built = deferred<CaptureGraph<FakeStream>>();
    const h = harness({ graph: () => built.promise });
    await attachedAndReady(h);
    h.controller.begin();
    await flush();
    expect(h.media).toHaveLength(1);
    h.controller.cancel();
    expect(h.media[0]?.track.stopped).toBe(true);
    built.resolve(h.graph);
    await flush();
    expect(h.counts.connected).toBe(0);
    // Built for a press that has ended: suspended, not left running.
    expect(h.counts.suspended).toBeGreaterThan(0);
  });

  test('a granted microphone is stopped when the graph cannot be built', async () => {
    const h = harness({ graph: () => Promise.reject(new Error('addModule failed')) });
    await attachedAndReady(h);
    h.controller.begin();
    await flush();
    expect(h.media[0]?.track.stopped).toBe(true);
    expect(h.failures).toEqual(['device']);
    expect(h.controller.phase()).toBe('idle');
  });

  test('a refused microphone is a permission failure and cancels the utterance', async () => {
    const h = harness({
      media: () => Promise.reject(new DOMException('denied', 'NotAllowedError')),
    });
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    expect(h.failures).toEqual(['permission']);
    expect(h.controller.phase()).toBe('idle');
    expect(snapshotUtterance(channelOf(worker)).state).toBe(UTTERANCE_CANCELLED);
  });

  test('a microphone lost mid-utterance cancels it and says so', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    h.loseMicrophone();
    expect(h.failures).toEqual(['lost']);
    expect(h.controller.phase()).toBe('idle');
    expect(snapshotUtterance(channelOf(worker)).state).toBe(UTTERANCE_CANCELLED);
  });

  test('a microphone lost after the commit leaves the final to arrive', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    h.controller.commit();
    h.loseMicrophone();
    expect(h.failures).toEqual([]);
    expect(h.controller.phase()).toBe('transcribing');
    worker.emit({ kind: 'final', utterance: lastUtterance(worker), fixed: '', tail: ' ls' });
    expect(h.finals).toEqual([{ text: 'ls', mode: 'prose' }]);
  });

  test('detach cancels, terminates the worker and frees the model', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    h.controller.detach();
    expect(worker.terminated).toBe(true);
    expect(h.media[0]?.track.stopped).toBe(true);
    expect(h.controller.phase()).toBe('checking');
  });

  test('a worker failure mid-utterance cancels it, reports, and leaves it failed', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    worker.emit({ kind: 'failed', reason: 'decode' });
    expect(h.failures).toEqual(['decode']);
    expect(worker.terminated).toBe(true);
    expect(h.controller.phase()).toBe('failed');
    // A press starts it again rather than offering a download.
    h.controller.refreshModel();
    await flush();
    expect(h.workers).toHaveLength(2);
    expect(h.controller.phase()).toBe('loading');
  });

  test('a module that will not compile fails silently until a press asks for it', async () => {
    const compile = deferred<WebAssembly.Module>();
    let attempts = 0;
    const h = harness({
      compile: () => {
        attempts += 1;
        return attempts === 1 ? Promise.reject(new Error('offline')) : compile.promise;
      },
    });
    h.controller.attach();
    await flush();
    expect(h.failures).toEqual([]);
    expect(h.controller.phase()).toBe('failed');
    h.controller.refreshModel();
    await flush();
    h.controller.begin();
    compile.reject(new Error('offline'));
    await flush();
    expect(h.failures).toEqual(['model']);
    expect(h.controller.phase()).toBe('failed');
  });

  test('a worker that fails as the keyboard is shown again reports nothing unasked', async () => {
    const h = harness();
    await attachedAndReady(h);
    h.controller.detach();
    h.controller.attach();
    await flush();
    h.workers.at(-1)?.emit({ kind: 'failed', reason: 'model' });
    expect(h.failures).toEqual([]);
    expect(h.controller.phase()).toBe('failed');
  });

  test('a replaced worker speaks for nothing', async () => {
    const h = harness();
    const first = await attachedAndReady(h);
    h.controller.refreshModel();
    await flush();
    first.emit({ kind: 'failed', reason: 'decode' });
    expect(h.failures).toEqual([]);
    expect(h.workers).toHaveLength(2);
  });

  test('refreshModel cancels the utterance it would strand', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    h.controller.refreshModel();
    expect(snapshotUtterance(channelOf(worker)).state).toBe(UTTERANCE_CANCELLED);
    expect(h.media[0]?.track.stopped).toBe(true);
    await flush();
    expect(h.controller.phase()).toBe('loading');
  });

  test('refreshModel picks up a model installed after attach', async () => {
    const h = harness({ installed: null });
    h.controller.attach();
    await flush();
    expect(h.workers).toHaveLength(0);
    h.setInstalled('small');
    h.controller.refreshModel();
    await flush();
    expect(h.workers).toHaveLength(1);
  });

  test('a graph still being built when the controller is destroyed is closed', async () => {
    const built = deferred<CaptureGraph<FakeStream>>();
    const h = harness({ graph: () => built.promise });
    await attachedAndReady(h);
    h.controller.begin();
    h.controller.destroy();
    built.resolve(h.graph);
    await flush();
    expect(h.counts.closed).toBe(1);
    expect(h.counts.connected).toBe(0);
  });
});
