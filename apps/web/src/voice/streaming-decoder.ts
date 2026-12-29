/**
 * The voice worker's decoding with the streaming recogniser: every sound is
 * encoded once, as it arrives, so what a commit waits for is the last chunk,
 * however long the dictation.
 *
 * The recogniser is fed the utterance in steps of one chunk. Its text's start
 * that no later audio can change is `fixed`; the rest is free to change until
 * the recogniser has heard past the end of the speech. From there, while Silero
 * hears no more, the text is the final's: a commit inserts it and decodes
 * nothing. A commit before that decodes what is missing, one chunk or two.
 *
 * Nothing is fed before Silero has heard speech, and an utterance with no speech
 * segment ends with no text. The recogniser loses a first word that no silence
 * precedes, so it starts `STREAM_LEAD_SAMPLES` before the onset, padded with
 * silence where the utterance starts later than that. It reads up to
 * `SPEECH_TAIL_SAMPLES` of a pause, and goes on one lead before the speech that
 * ends it, so a long pause costs nothing.
 */

import type { StreamingRuntime } from '@merkur/whisper-wasm/streaming';
import {
  type PcmChannel,
  readSamples,
  UTTERANCE_CANCELLED,
  utteranceId,
  utteranceState,
} from './pcm-channel';
import { WHISPER_SAMPLE_RATE } from './resampler';
import {
  createSpeechListener,
  createUtteranceLoop,
  type DecoderSink,
  type VoiceDecoder,
} from './utterance-loop';
import type { UtteranceContext } from './voice-worker-protocol';

/** Audio before the speech that the recogniser hears with it. */
export const STREAM_LEAD_SAMPLES = (WHISPER_SAMPLE_RATE * 6) / 10;
/**
 * Audio after the speech it hears: more than the third of a second it writes a
 * word behind hearing it, and the chunk that ends in.
 */
export const STREAM_TAIL_SAMPLES = WHISPER_SAMPLE_RATE;

export interface StreamingSettings {
  /** Threads while the user speaks; one fewer than the final's, for the terminal. */
  readonly partialThreads: number;
  /** Threads once the speech has stopped. */
  readonly finalThreads: number;
}

export type StreamingDecoderRuntime = Omit<
  StreamingRuntime,
  'load' | 'loadVad' | 'rehearse' | 'free'
>;

interface Progress {
  readonly id: number;
  /** The utterance's sample the recogniser hears next; -1 until it has started. */
  next: number;
  /** Samples the recogniser has been fed, the lead's padding included. */
  streamed: number;
  /** The fixed text last reported. */
  fixed: string;
  /** The speech end whose text has been reported as settled; -1 before one. */
  settledEnd: number;
}

export function createStreamingDecoder(
  channel: PcmChannel,
  runtime: StreamingDecoderRuntime,
  sink: DecoderSink,
  settings: StreamingSettings,
): VoiceDecoder {
  const listener = createSpeechListener(channel, runtime);
  const step = runtime.step();
  let progress: Progress = { id: 0, next: -1, streamed: 0, fixed: '', settledEnd: -1 };

  function start(context: UtteranceContext, onset: number): void {
    runtime.open(context.vocabulary, context.mode === 'command');
    const from = onset - STREAM_LEAD_SAMPLES;
    progress.next = Math.max(0, from);
    if (from >= 0) return;
    runtime.pcm(-from).fill(0);
    runtime.feed(-from, settings.partialThreads);
    progress.streamed = -from;
  }

  /** Whether the utterance up to `to` holds speech; the recogniser starts with the first. */
  function heardSpeech(context: UtteranceContext, to: number, last: boolean): boolean {
    const onset = listener.listen(to, last);
    if (progress.next >= 0) return true;
    if (onset >= 0) {
      start(context, onset);
      return true;
    }
    const run = runtime.speechRunStart();
    listener.release((run >= 0 ? run : listener.scanned()) - STREAM_LEAD_SAMPLES);
    return false;
  }

  /** Feeds one step of the audio up to `to`. Returns whether the text may have changed. */
  function feed(to: number, threads: number): boolean {
    const end = Math.min(to, progress.next + step);
    const samples = end - progress.next;
    readSamples(channel, progress.next, end, runtime.pcm(samples));
    const changed = runtime.feed(samples, threads);
    progress.next = end;
    progress.streamed += samples;
    return changed;
  }

  /** Whether the recogniser has written everything said before the pause at `end`. */
  function settled(end: number): boolean {
    return end >= 0 && progress.next >= end && runtime.heard(streamedAt(end));
  }

  /** Where in what the recogniser was fed the utterance's `sample` is. */
  function streamedAt(sample: number): number {
    return progress.streamed - (progress.next - sample);
  }

  /** Where the recogniser stops hearing the audio up to `to`: one tail into a pause. */
  function hearTo(to: number): number {
    const end = runtime.speechEnd();
    return end < 0 ? to : Math.min(to, end + STREAM_TAIL_SAMPLES);
  }

  /** Passes over the silence left unheard, once speech has ended the pause. */
  function skipPause(): void {
    const run = runtime.speechRunStart();
    if (run >= 0) progress.next = Math.max(progress.next, run - STREAM_LEAD_SAMPLES);
  }

  return createUtteranceLoop(channel, {
    open(id) {
      progress = { id, next: -1, streamed: 0, fixed: '', settledEnd: -1 };
      listener.open(id);
    },

    partial(context, written) {
      if (!heardSpeech(context, written, false)) return true;
      if (progress.settledEnd >= 0) skipPause();
      const to = hearTo(written);
      const end = runtime.speechEnd();
      const threads = end < 0 ? settings.partialThreads : settings.finalThreads;
      const changed = progress.next < to && feed(to, threads);
      const settles = settled(end) && progress.settledEnd !== end;
      if (settles) progress.settledEnd = end;
      if (changed || settles) {
        const text = runtime.text();
        progress.fixed = runtime.fixedText();
        const rest = text.slice(progress.fixed.length).trimStart();
        sink.partial(progress.id, {
          fixed: progress.fixed,
          agreed: settles ? rest : '',
          tentative: settles ? '' : rest,
        });
      }
      const resumes = end < 0 ? 0 : listener.scanned() - STREAM_LEAD_SAMPLES;
      listener.release(Math.max(progress.next, resumes));
      return progress.next >= to;
    },

    final(context, endedAt) {
      if (!heardSpeech(context, endedAt, true)) {
        sink.final(progress.id, '', '');
        return;
      }
      if (progress.settledEnd >= 0) skipPause();
      const to = hearTo(endedAt);
      const end = runtime.speechEnd();
      while (progress.next < to && !settled(end)) {
        if (utteranceId(channel) !== progress.id) return;
        if (utteranceState(channel) === UTTERANCE_CANCELLED) return;
        feed(to, settings.finalThreads);
      }
      runtime.finish(streamedAt(end < 0 ? endedAt : Math.min(end, endedAt)), settings.finalThreads);
      sink.final(progress.id, progress.fixed, runtime.text().slice(progress.fixed.length));
    },
  });
}
