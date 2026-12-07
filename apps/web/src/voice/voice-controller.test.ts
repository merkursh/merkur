import { describe, expect, test } from 'bun:test';
import { TERMINAL_MODE_PREDICTION_SAFE } from '@merkur/shared';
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
import type { MainToVoiceWorker, VoiceWorkerToMain } from './voice-worker-protocol';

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

function harness(
  options: { installed?: boolean; mode?: number; media?: () => Promise<FakeStream> } = {},
) {
  const workers: FakeWorker[] = [];
  const graphSent: MainToCapture[] = [];
  const phases: VoicePhase[] = [];
  const partials: string[] = [];
  const finals: Array<{ text: string; mode: DictationMode }> = [];
  const failures: VoiceFailure[] = [];
  const media: ReturnType<typeof fakeStream>[] = [];
  const constraints: MediaStreamConstraints[] = [];
  let connected = 0;
  let disconnected = 0;
  let suspended = 0;
  let toMain: ((message: CaptureToMain) => void) | null = null;
  let installed = options.installed ?? true;

  const graph: CaptureGraph<FakeStream> = {
    send: (message) => graphSent.push(message),
    connect() {
      connected += 1;
      return () => {
        disconnected += 1;
      };
    },
    resume: async () => {},
    suspend: async () => {
      suspended += 1;
    },
    close: async () => {},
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
      async createCaptureGraph(onMessage) {
        toMain = onMessage;
        return graph;
      },
      createWorker() {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker;
      },
      compileWhisper: async () => new WebAssembly.Module(EMPTY_MODULE),
      modelInstalled: async () => installed,
      settings: () => ({ partialThreads: 2, finalThreads: 3, finalBeamSize: 1 }),
    },
    onPhase: (phase) => phases.push(phase),
    onPartial: (text) => partials.push(text),
    onFinal: (text, mode) => finals.push({ text, mode }),
    onFailure: (failure) => failures.push(failure),
    terminalMode: () => options.mode ?? 0,
    screenText: () => Promise.resolve('README.md'),
  });

  return {
    controller,
    workers,
    graphSent,
    phases,
    partials,
    finals,
    failures,
    media,
    constraints,
    counts: () => ({ connected, disconnected, suspended }),
    capture: (message: CaptureToMain) => toMain?.(message),
    setInstalled: (value: boolean) => {
      installed = value;
    },
  };
}

async function attachedAndReady(h: ReturnType<typeof harness>): Promise<FakeWorker> {
  h.controller.attach();
  await flush();
  const worker = h.workers[0];
  if (worker === undefined) throw new Error('no worker');
  worker.emit({ kind: 'ready' });
  return worker;
}

function lastUtterance(worker: FakeWorker): number {
  const prompt = worker.sent.filter((message) => message.kind === 'prompt').at(-1);
  if (prompt?.kind !== 'prompt') throw new Error('no prompt');
  return prompt.utterance;
}

describe('voice controller', () => {
  test('no model: no worker, and a press does nothing', async () => {
    const h = harness({ installed: false });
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
    expect(init?.kind).toBe('init');
    expect(h.phases).toEqual(['loading', 'idle']);
  });

  test('a press opens the microphone unprocessed and listens on the first sample', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    expect(h.constraints).toEqual([VOICE_MICROPHONE_CONSTRAINTS]);
    expect(h.graphSent[0]?.kind).toBe('channel');
    expect(h.counts().connected).toBe(1);
    expect(h.controller.phase()).toBe('opening');
    h.capture({ kind: 'first-sample', utterance: lastUtterance(worker) });
    expect(h.controller.phase()).toBe('listening');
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
    expect(prompt?.kind === 'prompt' && prompt.prompt.startsWith('README.md\n')).toBe(true);
  });

  test('prose asks for no screen text and sends its prompt at once', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    expect(worker.sent.at(-1)).toEqual({
      kind: 'prompt',
      utterance: lastUtterance(worker),
      prompt: '',
    });
  });

  test('partials feed the preedit; a commit stops capture and the final lands once', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    const id = lastUtterance(worker);
    worker.emit({ kind: 'partial', utterance: id, text: ' git sta' });
    expect(h.partials).toEqual([' git sta']);
    h.controller.commit();
    expect(h.graphSent.at(-1)).toEqual({ kind: 'stop' });
    expect(h.controller.phase()).toBe('transcribing');
    // A partial that raced the commit no longer reaches the preedit.
    worker.emit({ kind: 'partial', utterance: id, text: ' git stat' });
    h.capture({ kind: 'ended', utterance: id });
    expect(h.media[0]?.track.stopped).toBe(true);
    worker.emit({ kind: 'final', utterance: id, text: ' git status' });
    expect(h.finals).toEqual([{ text: ' git status', mode: 'prose' }]);
    expect(h.partials).toEqual([' git sta', '', '']);
    expect(h.controller.phase()).toBe('idle');
  });

  test('a commit before the microphone connects ends the utterance once it does', async () => {
    let release: (stream: FakeStream) => void = () => {};
    const pending = new Promise<FakeStream>((resolve) => {
      release = resolve;
    });
    const h = harness({ media: () => pending });
    await attachedAndReady(h);
    h.controller.begin();
    h.controller.commit();
    await flush();
    expect(h.graphSent.some((message) => message.kind === 'stop')).toBe(false);
    release(fakeStream().stream);
    await flush();
    expect(h.graphSent.at(-1)).toEqual({ kind: 'stop' });
  });

  test('cancel discards the utterance, clears the preedit and closes the microphone', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    const id = lastUtterance(worker);
    h.controller.cancel();
    expect(h.partials.at(-1)).toBe('');
    expect(h.media[0]?.track.stopped).toBe(true);
    expect(h.counts().disconnected).toBe(1);
    worker.emit({ kind: 'final', utterance: id, text: ' too late' });
    expect(h.finals).toHaveLength(0);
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
    const init = worker.sent[0];
    if (init?.kind !== 'init') throw new Error('no init');
    expect(snapshotUtterance(pcmChannelFrom(init.channel)).state).toBe(UTTERANCE_CANCELLED);
  });

  test('detach cancels, terminates the worker and frees the model', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    h.controller.detach();
    expect(worker.terminated).toBe(true);
    expect(h.media[0]?.track.stopped).toBe(true);
    expect(h.controller.phase()).toBe('no-model');
  });

  test('a worker failure mid-utterance cancels it and reports', async () => {
    const h = harness();
    const worker = await attachedAndReady(h);
    h.controller.begin();
    await flush();
    worker.emit({ kind: 'failed', reason: 'decode' });
    expect(h.failures).toEqual(['decode']);
    expect(worker.terminated).toBe(true);
    expect(h.controller.phase()).toBe('no-model');
  });

  test('refreshModel picks up a model installed after attach', async () => {
    const h = harness({ installed: false });
    h.controller.attach();
    await flush();
    expect(h.workers).toHaveLength(0);
    h.setInstalled(true);
    h.controller.refreshModel();
    await flush();
    expect(h.workers).toHaveLength(1);
  });
});
