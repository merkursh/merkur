/**
 * The voice worker's decoding with Whisper: partials while the user speaks, and
 * at the commit one final decode of only the audio no partial has fixed.
 *
 * `utterance-loop.ts` says when each runs. Commit and cancel reach a running decode
 * through the abort check, which whisper.cpp polls between graph nodes: a
 * partial stops as soon as the utterance is no longer open, and the final
 * starts at once on every thread.
 *
 * A partial that starts in a pause, after Silero has heard the speech end, is
 * the final ahead of time, the same decode on the same threads, and while no
 * speech follows it, nothing is decoded again. A commit then inserts its text, waiting
 * only for what is left of the pass if it is still running. A partial running
 * when the speech ends is stopped for it. A decode reads up to
 * `SPEECH_TAIL_SAMPLES` of a pause, never the rest.
 *
 * Partials settle text by local agreement (LocalAgreement-2): the words two
 * consecutive passes agree on, from the start of the window, are `agreed`.
 * Partials keep Whisper's segments, and a segment that is not the pass's last
 * and whose words are all agreed becomes fixed, its text final, and the window
 * restarts where it ends: a segment boundary is where Whisper itself would
 * start its next window, so the audio is cut where the model cuts it. Each
 * later pass decodes only the audio after the fixed text, conditioned on
 * it as Whisper conditions a window on the one before, so a partial costs the
 * phrase being spoken, not the whole dictation; and the final decodes only that
 * tail, so the commit waits on the last phrase, not on everything said. Fixed
 * text is still not input: nothing reaches the PTY before the user commits.
 *
 * A window longer than Whisper's 30 s, with no agreed segment to cut at, slides
 * on Whisper's own segment timestamps: every segment but the last becomes
 * fixed. A window of one segment fixes it and restarts at its end, as
 * whisper.cpp's own seek does, so audio after it is decoded again rather than
 * skipped.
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

import type {
  TranscribedSegment,
  TranscribeOptions,
  TranscribeResult,
  WhisperRuntime,
} from '@merkur/whisper-wasm';
import {
  type PcmChannel,
  readSamples,
  snapshotUtterance,
  UTTERANCE_CANCELLED,
  UTTERANCE_ENDED,
  UTTERANCE_OPEN,
  utteranceId,
  utteranceState,
  writtenSamples,
} from './pcm-channel';
import { WHISPER_SAMPLE_RATE } from './resampler';
import {
  createSpeechListener,
  createUtteranceLoop,
  type DecoderSink,
  type VoiceDecoder,
} from './utterance-loop';
import { dictationPrompt } from './voice-text';
import type { PartialTranscript, UtteranceContext } from './voice-worker-protocol';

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
/**
 * Audio after the speech's end that Whisper decodes with it: a soft last
 * syllable can outlast the chunk Silero's probability fell in, as a soft first
 * one can precede its rise.
 */
export const SPEECH_TAIL_SAMPLES = SPEECH_LEAD_SAMPLES;

/** The whisper-wasm runtime surface the decoder uses. */
export type DecoderRuntime = Omit<WhisperRuntime, 'load' | 'loadVad' | 'free'>;

export interface DecoderSettings {
  readonly partialThreads: number;
  readonly finalThreads: number;
  readonly finalBeamSize: number;
}

interface UtteranceProgress {
  readonly id: number;
  /** The Whisper prompt for the utterance. */
  readonly prompt: string;
  fixedText: string;
  /** The last partial's words after the fixed text, for the next pass to agree with. */
  previousWords: readonly string[];
  /** Absolute sample where the decode window starts. */
  windowStart: number;
  /** Silero VAD has found a speech segment in this utterance. */
  speechSeen: boolean;
  /** The speech end the last completed pass in a pause started after; -1 before one. */
  settledEnd: number;
  /** That pass's text: the utterance's after the fixed text, while no speech follows it. */
  settledText: string;
}

function freshProgress(id: number, prompt: string): UtteranceProgress {
  return {
    id,
    prompt,
    fixedText: '',
    previousWords: [],
    windowStart: 0,
    speechSeen: false,
    settledEnd: -1,
    settledText: '',
  };
}

function wordsOf(text: string): string[] {
  return text.split(' ').filter((word) => word.length > 0);
}

/** How many leading words two passes share. */
function agreedLength(current: readonly string[], previous: readonly string[]): number {
  let count = 0;
  while (count < current.length && count < previous.length) {
    if (current[count] !== previous[count]) break;
    count += 1;
  }
  return count;
}

export function createWhisperDecoder(
  channel: PcmChannel,
  runtime: DecoderRuntime,
  sink: DecoderSink,
  settings: DecoderSettings,
): VoiceDecoder {
  const listener = createSpeechListener(channel, runtime);
  let utterance = 0;
  let progress: UtteranceProgress | null = null;

  /**
   * The utterance's prompt, then the text fixed so far: a window after a cut is
   * conditioned on what was said before it, as Whisper conditions each 30 s
   * window on the last. whisper.cpp keeps a long prompt's tail, the fixed text.
   */
  function promptFor(current: UtteranceProgress): string {
    return current.prompt + current.fixedText;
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
    listener.release(sample);
  }

  /**
   * Whether the utterance up to `to` holds speech. Until it does the window
   * moves up to one lead before the earliest onset still possible, and when it
   * does, to one lead before the onset.
   */
  function heardSpeech(current: UtteranceProgress, to: number, last: boolean): boolean {
    const onset = listener.listen(to, last);
    if (current.speechSeen) return true;
    if (onset >= 0) {
      current.speechSeen = true;
      startWindowAt(current, onset - SPEECH_LEAD_SAMPLES);
      return true;
    }
    const run = runtime.speechRunStart();
    startWindowAt(current, (run >= 0 ? run : listener.scanned()) - SPEECH_LEAD_SAMPLES);
    return false;
  }

  /** Where a decode of the audio up to `to` stops: at most one tail into a pause. */
  function decodeEnd(to: number): number {
    const speechEnd = runtime.speechEnd();
    return speechEnd < 0 ? to : Math.min(to, speechEnd + SPEECH_TAIL_SAMPLES);
  }

  /** Whether a pass in a pause heard everything said: no speech since the pause it started in. */
  function settled(current: UtteranceProgress): boolean {
    return current.settledEnd >= 0 && runtime.speechEnd() === current.settledEnd;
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
        prompt: promptFor(current),
      },
      abort,
    );
    if (result.kind === 'aborted') return false;
    current.previousWords = [];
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

  /** One pass over the open utterance. Returns whether it heard all `written` samples. */
  function decodePartial(current: UtteranceProgress, written: number): boolean {
    const id = current.id;
    if (!heardSpeech(current, written, false) || settled(current)) return true;
    const pause = runtime.speechEnd();
    const threads = pause < 0 ? settings.partialThreads : settings.finalThreads;
    /** Whether a commit takes this pass's text, answered once, when it lands. */
    let taken: boolean | null = null;
    // A pass started in speech gives way to one that has all of it as soon as the
    // speech ends. One started in a pause does not give way, so every other pass
    // at least completes, however slow the device and however often the speaker
    // pauses.
    const givesWay = (): boolean => {
      if (utteranceId(channel) !== id) return true;
      const state = utteranceState(channel);
      if (state === UTTERANCE_OPEN) {
        if (pause >= 0) return false;
        listener.listen(writtenSamples(channel), false);
        return runtime.speechEnd() >= 0;
      }
      if (state !== UTTERANCE_ENDED || pause < 0) return true;
      if (taken === null) {
        listener.listen(snapshotUtterance(channel).endedAt, true);
        taken = runtime.speechEnd() === pause;
      }
      return !taken;
    };
    // Whisper stops on the first yes and is asked again on its way out, by when
    // the speech may have resumed.
    let gaveWay = false;
    const abort = (): boolean => {
      gaveWay ||= givesWay();
      return gaveWay;
    };
    const end = decodeEnd(written);
    while (end - current.windowStart > WHISPER_WINDOW_SAMPLES) {
      if (!slide(current, threads, abort)) return false;
    }
    if (pause >= 0) {
      const result = decode(current.windowStart, end, finalProfile(current), abort);
      if (result.kind === 'aborted') return false;
      current.settledEnd = pause;
      current.settledText = result.text;
      current.previousWords = wordsOf(result.text);
      // What a commit inserts: as settled as words two passes agree on.
      const agreed = current.previousWords.join(' ');
      sink.partial(id, { fixed: current.fixedText, agreed, tentative: '' });
      return true;
    }
    const result = decode(
      current.windowStart,
      end,
      {
        threads,
        partial: true,
        segmented: true,
        beamSize: 1,
        prompt: promptFor(current),
      },
      abort,
    );
    if (result.kind === 'aborted') return false;
    sink.partial(id, agree(current, result.segments, end - current.windowStart));
    return true;
  }

  /** The decode a commit inserts, whether it runs at the commit or in the pause before it. */
  function finalProfile(current: UtteranceProgress): Omit<TranscribeOptions, 'samples'> {
    return {
      threads: settings.finalThreads,
      partial: false,
      segmented: false,
      beamSize: settings.finalBeamSize,
      prompt: promptFor(current),
    };
  }

  /**
   * LocalAgreement-2 over one pass: the words it shares with the pass before
   * are agreed. The leading segments whose words are all agreed are fixed, all
   * but the pass's last segment, and the window restarts where the last of them
   * ends. A boundary at zero or past the decoded audio cuts nowhere.
   */
  function agree(
    current: UtteranceProgress,
    segments: readonly TranscribedSegment[],
    decoded: number,
  ): PartialTranscript {
    const texts: string[] = [];
    const ends: number[] = [];
    for (const segment of segments) {
      texts.push(...wordsOf(segment.text));
      ends.push(texts.length);
    }
    const agreed = agreedLength(texts, current.previousWords);
    let fixedCount = 0;
    let cut = 0;
    for (let index = 0; index < segments.length - 1; index += 1) {
      const end = ends[index] ?? 0;
      const boundary = segments[index]?.endSample ?? 0;
      if (end > agreed) break;
      if (end > fixedCount && boundary > 0 && boundary <= decoded) {
        fixedCount = end;
        cut = boundary;
      }
    }
    if (fixedCount > 0) {
      for (const text of texts.slice(0, fixedCount)) current.fixedText += ` ${text}`;
      startWindowAt(current, current.windowStart + cut);
    }
    current.previousWords = texts.slice(fixedCount);
    return {
      fixed: current.fixedText,
      agreed: texts.slice(fixedCount, agreed).join(' '),
      tentative: texts.slice(agreed).join(' '),
    };
  }

  function decodeFinal(current: UtteranceProgress, endedAt: number): void {
    const id = current.id;
    const abort = (): boolean =>
      utteranceId(channel) !== id || utteranceState(channel) === UTTERANCE_CANCELLED;
    if (!heardSpeech(current, endedAt, true)) {
      sink.final(id, current.fixedText, '');
      return;
    }
    if (settled(current)) {
      sink.final(id, current.fixedText, current.settledText);
      return;
    }
    const end = decodeEnd(endedAt);
    while (end - current.windowStart > WHISPER_WINDOW_SAMPLES) {
      if (!slide(current, settings.finalThreads, abort)) return;
    }
    if (end <= current.windowStart) {
      sink.final(id, current.fixedText, '');
      return;
    }
    const result = decode(current.windowStart, end, finalProfile(current), abort);
    if (result.kind === 'aborted') return;
    sink.final(id, current.fixedText, result.text);
  }

  /** The utterance's progress; its prompt is known from the first step on. */
  function progressOf(context: UtteranceContext): UtteranceProgress {
    progress ??= freshProgress(utterance, dictationPrompt(context.mode, context.vocabulary));
    return progress;
  }

  return createUtteranceLoop(channel, {
    open(id) {
      utterance = id;
      progress = null;
      listener.open(id);
    },
    partial: (context, written) => decodePartial(progressOf(context), written),
    final: (context, endedAt) => decodeFinal(progressOf(context), endedAt),
  });
}
