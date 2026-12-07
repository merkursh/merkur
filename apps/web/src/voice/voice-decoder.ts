/**
 * The voice worker's decode loop: partials while the user speaks, one final
 * decode when they commit.
 *
 * Event-driven, with no timer anywhere. A partial starts when the previous one
 * has finished and the channel holds audio it has not decoded, so the cadence
 * is the device's own decode speed. Commit and cancel reach a running decode
 * through the abort check, which whisper.cpp polls between graph nodes: a
 * partial stops as soon as the utterance is no longer open, and the final
 * starts at once on every thread.
 *
 * A window longer than Whisper's 30 s slides on Whisper's own segment
 * timestamps: the window is decoded with timestamps, every segment but the
 * last becomes fixed text, and the window restarts where the last fixed
 * segment ended. A window of one segment fixes it and restarts at its end, as
 * whisper.cpp's own seek does, so audio after it is decoded again rather than
 * skipped. Fixed text is still only preedit; nothing reaches the PTY before
 * the user commits.
 *
 * Nothing is decoded before Silero VAD has heard speech. Whisper turns silence
 * and breath into words, so an utterance with no speech segment ends with no
 * text and shows no partials. Silero streams over the utterance, each sample
 * once; until it hears speech the window holds `SPEECH_LEAD_SAMPLES` before
 * the earliest onset still possible, so leading silence is never encoded.
 *
 * The window's start is what the decoder still needs, and it publishes it to
 * the channel (`retainFrom`): the producer never records over it.
 */

import type { TranscribeOptions, TranscribeResult } from '@merkur/whisper-wasm';
import {
  type PcmChannel,
  readSamples,
  retainedAtOpen,
  retainFrom,
  snapshotUtterance,
  UTTERANCE_CANCELLED,
  UTTERANCE_ENDED,
  UTTERANCE_OPEN,
  type UtteranceSnapshot,
  utteranceId,
  utteranceState,
  waitForChange,
} from './pcm-channel';
import { WHISPER_SAMPLE_RATE } from './resampler';

/** Whisper's encoder window. */
export const WHISPER_WINDOW_SAMPLES = 30 * WHISPER_SAMPLE_RATE;
/**
 * whisper.cpp decodes nothing shorter than 100 ms (`delta_min`, ten mel
 * frames). A shorter window is padded with silence to exactly that.
 */
export const WHISPER_MIN_SAMPLES = WHISPER_SAMPLE_RATE / 10;
/**
 * Audio before the speech's onset that Whisper decodes with it. Silero's onset
 * is a 32 ms chunk, named once its probability has risen, so a soft first
 * syllable can start before it; four times Silero's 250 ms minimum segment.
 */
export const SPEECH_LEAD_SAMPLES = WHISPER_SAMPLE_RATE;

/** The whisper-wasm runtime surface the decoder uses (`WhisperRuntime`). */
export interface DecoderRuntime {
  pcm(samples: number): Float32Array;
  readonly speechChunk: number;
  resetSpeech(): void;
  feedSpeech(samples: number, last: boolean): number;
  speechRunStart(): number;
  transcribe(options: TranscribeOptions, shouldAbort: () => boolean): TranscribeResult;
}

export interface DecoderSink {
  partial(utterance: number, text: string): void;
  final(utterance: number, text: string): void;
}

export interface DecoderSettings {
  readonly partialThreads: number;
  readonly finalThreads: number;
  readonly finalBeamSize: number;
}

export interface VoiceDecoder {
  /** The Whisper prompt for an utterance, sent by the main thread when it opens. */
  setPrompt(utterance: number, prompt: string): void;
  /** Runs until `stop`; decode failures reject it. */
  run(): Promise<void>;
  stop(): void;
}

interface UtteranceProgress {
  readonly id: number;
  fixedText: string;
  /** Absolute sample where the decode window starts. */
  windowStart: number;
  /** What the decoder last published as retained (`retainFrom`). */
  retained: number;
  /** Samples Silero has been fed. */
  scanned: number;
  /** `written` at the last completed partial. */
  decodedWritten: number;
  /** Silero VAD has found a speech segment in this utterance. */
  speechSeen: boolean;
  finished: boolean;
}

export function createVoiceDecoder(
  channel: PcmChannel,
  runtime: DecoderRuntime,
  sink: DecoderSink,
  settings: DecoderSettings,
): VoiceDecoder {
  const prompts = new Map<number, string>();
  let stopped = false;
  let promptArrived: (() => void) | null = null;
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
  let progress: UtteranceProgress = {
    id: 0,
    fixedText: '',
    windowStart: 0,
    retained: retainedAtOpen(0),
    scanned: 0,
    decodedWritten: 0,
    speechSeen: false,
    finished: true,
  };

  function promptFor(id: number): string {
    return prompts.get(id) ?? '';
  }

  /**
   * Copy `[from, to)` into whisper's buffer, padded with silence up to the
   * decoder's minimum, and decode it.
   */
  function decode(
    from: number,
    to: number,
    options: Omit<TranscribeOptions, 'samples'>,
    shouldAbort: () => boolean,
  ): TranscribeResult {
    const length = to - from;
    const samples = Math.max(length, WHISPER_MIN_SAMPLES);
    const pcm = runtime.pcm(samples);
    readSamples(channel, from, to, pcm);
    if (samples > length) pcm.fill(0, length, samples);
    return runtime.transcribe({ ...options, samples }, shouldAbort);
  }

  /** Move the window's start to `sample` and let the producer reuse what is behind it. */
  function startWindowAt(current: UtteranceProgress, sample: number): void {
    if (sample <= current.windowStart) return;
    current.windowStart = sample;
    current.retained = retainFrom(channel, current.retained, sample);
  }

  /**
   * Whether the utterance up to `to` holds speech. Silero is fed the audio it
   * has not seen, in whole chunks until the utterance's `last` call; until it
   * hears speech the window moves up to one lead before the earliest onset
   * still possible, and when it does, to one lead before the onset.
   */
  function heardSpeech(current: UtteranceProgress, to: number, last: boolean): boolean {
    if (current.speechSeen) return true;
    const chunk = runtime.speechChunk;
    const end = last ? to : current.scanned + Math.floor((to - current.scanned) / chunk) * chunk;
    let onset = -1;
    if (end > current.scanned) {
      const length = end - current.scanned;
      readSamples(channel, current.scanned, end, runtime.pcm(length));
      onset = runtime.feedSpeech(length, last);
      current.scanned = end;
    }
    if (onset >= 0) {
      current.speechSeen = true;
      startWindowAt(current, onset - SPEECH_LEAD_SAMPLES);
      return true;
    }
    const run = runtime.speechRunStart();
    startWindowAt(current, (run >= 0 ? run : current.scanned) - SPEECH_LEAD_SAMPLES);
    return false;
  }

  /**
   * Fix every segment of a full window but the last, and move the window to
   * where the last fixed one ended. Returns false when aborted.
   */
  function slide(current: UtteranceProgress, threads: number, abort: () => boolean): boolean {
    const result = decode(
      current.windowStart,
      current.windowStart + WHISPER_WINDOW_SAMPLES,
      {
        threads,
        partial: true,
        segmented: true,
        beamSize: 1,
        prompt: promptFor(current.id),
      },
      abort,
    );
    if (result.kind === 'aborted') return false;
    const { segments } = result;
    const fixedCount = segments.length > 1 ? segments.length - 1 : segments.length;
    let advance = 0;
    for (let index = 0; index < fixedCount; index += 1) {
      const segment = segments[index];
      if (segment === undefined) continue;
      current.fixedText += segment.text;
      advance = segment.endSample;
    }
    // No segment, or a boundary at zero, would never move the window: whisper
    // heard nothing in it, or cannot emit such a boundary for a segment with
    // text, and the loop must not depend on that.
    if (advance <= 0 || advance > WHISPER_WINDOW_SAMPLES) advance = WHISPER_WINDOW_SAMPLES;
    startWindowAt(current, current.windowStart + advance);
    return true;
  }

  function decodePartial(current: UtteranceProgress, snapshot: UtteranceSnapshot): void {
    const id = current.id;
    const abort = (): boolean =>
      utteranceId(channel) !== id || utteranceState(channel) !== UTTERANCE_OPEN;
    if (!heardSpeech(current, snapshot.written, false)) {
      current.decodedWritten = snapshot.written;
      return;
    }
    while (snapshot.written - current.windowStart > WHISPER_WINDOW_SAMPLES) {
      if (!slide(current, settings.partialThreads, abort)) return;
    }
    const result = decode(
      current.windowStart,
      snapshot.written,
      {
        threads: settings.partialThreads,
        partial: true,
        segmented: false,
        beamSize: 1,
        prompt: promptFor(id),
      },
      abort,
    );
    if (result.kind === 'aborted') return;
    current.decodedWritten = snapshot.written;
    sink.partial(id, current.fixedText + result.text);
  }

  function decodeFinal(current: UtteranceProgress, end: number): void {
    const id = current.id;
    const abort = (): boolean =>
      utteranceId(channel) !== id || utteranceState(channel) === UTTERANCE_CANCELLED;
    if (!heardSpeech(current, end, true)) {
      current.finished = true;
      prompts.delete(id);
      sink.final(id, '');
      return;
    }
    while (end - current.windowStart > WHISPER_WINDOW_SAMPLES) {
      if (!slide(current, settings.finalThreads, abort)) return;
    }
    current.finished = true;
    if (end <= current.windowStart) {
      sink.final(id, current.fixedText);
      return;
    }
    const result = decode(
      current.windowStart,
      end,
      {
        threads: settings.finalThreads,
        partial: false,
        segmented: false,
        beamSize: settings.finalBeamSize,
        prompt: promptFor(id),
      },
      abort,
    );
    if (result.kind === 'aborted') return;
    prompts.delete(id);
    sink.final(id, current.fixedText + result.text);
  }

  return {
    setPrompt(utterance, prompt) {
      prompts.set(utterance, prompt);
      // Prompts of utterances that can no longer be decoded are dropped here,
      // so the map holds at most the current and the next.
      for (const id of prompts.keys()) if (id < utterance - 1) prompts.delete(id);
      const resume = promptArrived;
      promptArrived = null;
      resume?.();
    },
    stop() {
      stopped = true;
      const resume = promptArrived;
      promptArrived = null;
      resume?.();
    },
    async run() {
      while (!stopped) {
        const snapshot = snapshotUtterance(channel);
        if (snapshot.utterance !== progress.id) {
          progress = {
            id: snapshot.utterance,
            fixedText: '',
            windowStart: 0,
            retained: retainedAtOpen(snapshot.utterance),
            scanned: 0,
            decodedWritten: 0,
            speechSeen: false,
            finished: false,
          };
          runtime.resetSpeech();
        }
        if (snapshot.state === UTTERANCE_CANCELLED) progress.finished = true;
        if (!progress.finished && !prompts.has(progress.id)) {
          // The main thread sends every utterance's prompt as it opens it; no
          // decode runs on a prompt it has not seen.
          await new Promise<void>((resolve) => {
            promptArrived = resolve;
          });
          continue;
        }
        if (!progress.finished && snapshot.state === UTTERANCE_ENDED) {
          decodeFinal(progress, snapshot.endedAt);
          continue;
        }
        if (
          !progress.finished &&
          snapshot.state === UTTERANCE_OPEN &&
          snapshot.written > progress.decodedWritten
        ) {
          decodePartial(progress, snapshot);
          await yieldToMessages();
          continue;
        }
        await waitForChange(channel, snapshot);
      }
      yieldPort.port1.close();
    },
  };
}
