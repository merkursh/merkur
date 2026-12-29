/**
 * What the voice worker's two decoders share: the loop that follows the capture
 * channel from utterance to utterance, and the speech gate's walk over each.
 *
 * Event-driven, with no timer anywhere. A partial step starts when the previous
 * one has finished and the channel holds audio it has not heard, so the cadence
 * is the device's own speed; the final step runs once the utterance has ended.
 */

import type { SpeechGate } from '@merkur/whisper-wasm/speech';
import {
  type PcmChannel,
  readSamples,
  retainedAtOpen,
  retainFrom,
  snapshotUtterance,
  UTTERANCE_CANCELLED,
  UTTERANCE_ENDED,
  UTTERANCE_OPEN,
  waitForChange,
} from './pcm-channel';
import type { PartialTranscript, UtteranceContext } from './voice-worker-protocol';

export interface DecoderSink {
  partial(utterance: number, transcript: PartialTranscript): void;
  /**
   * The utterance's transcript is `fixed + tail`. `fixed` extends every
   * `fixed` the partials reported; `tail` is what the commit had to wait for.
   */
  final(utterance: number, fixed: string, tail: string): void;
}

export interface VoiceDecoder {
  /** What an utterance is decoded with, sent by the main thread when it opens. */
  setContext(utterance: number, context: UtteranceContext): void;
  /** Runs until `stop`; decode failures reject it. */
  run(): Promise<void>;
  stop(): void;
}

/** One engine's half of the loop. */
export interface UtteranceSteps {
  /** Another utterance is current: forget the last. */
  open(utterance: number): void;
  /**
   * Decode more of the open utterance, `written` samples long so far. Returns
   * whether all of them are heard; until then it is asked again at once.
   */
  partial(context: UtteranceContext, written: number): boolean;
  /** Decode the rest of the utterance, which ended at `endedAt`, unless it is cancelled. */
  final(context: UtteranceContext, endedAt: number): void;
}

export function createUtteranceLoop(channel: PcmChannel, steps: UtteranceSteps): VoiceDecoder {
  const contexts = new Map<number, UtteranceContext>();
  let stopped = false;
  let contextArrived: (() => void) | null = null;
  // A macrotask boundary, so the worker's messages are served between
  // back-to-back partials; a microtask would not let them in.
  const yieldPort = new MessageChannel();
  let yielded: (() => void) | null = null;
  yieldPort.port1.onmessage = () => {
    const resume = yielded;
    yielded = null;
    resume?.();
  };
  function yieldToMessages(): Promise<void> {
    return new Promise((resolve) => {
      yielded = resolve;
      yieldPort.port2.postMessage(0);
    });
  }
  function resumeWaiting(): void {
    const resume = contextArrived;
    contextArrived = null;
    resume?.();
  }

  return {
    setContext(utterance, context) {
      contexts.set(utterance, context);
      // Contexts of utterances that can no longer be decoded are dropped here,
      // so the map holds at most the current and the next.
      for (const id of contexts.keys()) if (id < utterance - 1) contexts.delete(id);
      resumeWaiting();
    },
    stop() {
      stopped = true;
      resumeWaiting();
    },
    async run() {
      let id = 0;
      let finished = true;
      let heard = 0;
      while (!stopped) {
        const snapshot = snapshotUtterance(channel);
        if (snapshot.utterance !== id) {
          id = snapshot.utterance;
          finished = false;
          heard = 0;
          steps.open(id);
        }
        if (snapshot.state === UTTERANCE_CANCELLED) finished = true;
        if (!finished) {
          const context = contexts.get(id);
          if (context === undefined) {
            // The main thread sends every utterance's context as it opens it; no
            // decode runs on one it has not seen.
            await new Promise<void>((resolve) => {
              contextArrived = resolve;
            });
            continue;
          }
          if (snapshot.state === UTTERANCE_ENDED) {
            steps.final(context, snapshot.endedAt);
            finished = true;
            contexts.delete(id);
            continue;
          }
          if (snapshot.state === UTTERANCE_OPEN && snapshot.written > heard) {
            if (steps.partial(context, snapshot.written)) heard = snapshot.written;
            await yieldToMessages();
            continue;
          }
        }
        await waitForChange(channel, snapshot);
      }
      yieldPort.port1.close();
    },
  };
}

/** Silero's walk over an utterance, each sample once, and the ring it holds back. */
export interface SpeechListener {
  open(utterance: number): void;
  /** Samples Silero has heard. */
  scanned(): number;
  /**
   * Feed Silero the audio up to `to` it has not heard, in whole chunks until the
   * utterance's `last` call. Returns the onset of the first speech, or -1.
   */
  listen(to: number, last: boolean): number;
  /** The decoder reads nothing before `sample` again: the producer may reuse what is behind it. */
  release(sample: number): void;
}

export function createSpeechListener(
  channel: PcmChannel,
  gate: Omit<SpeechGate, 'loadVad'>,
): SpeechListener {
  let scanned = 0;
  let retained = 0;
  return {
    open(utterance) {
      scanned = 0;
      retained = retainedAtOpen(utterance);
      gate.resetSpeech();
    },
    scanned: () => scanned,
    listen(to, last) {
      const chunk = gate.speechChunk;
      const end = last ? to : scanned + Math.floor((to - scanned) / chunk) * chunk;
      if (end <= scanned) return -1;
      const length = end - scanned;
      readSamples(channel, scanned, end, gate.pcm(length));
      const onset = gate.feedSpeech(length, last);
      scanned = end;
      return onset;
    },
    release(sample) {
      // Silero can be part of a chunk behind the decoder.
      const oldest = Math.min(sample, scanned);
      if (oldest > Math.max(0, retained)) retained = retainFrom(channel, retained, oldest);
    },
  };
}
