import { describe, expect, test } from 'bun:test';
import type { TranscribeOptions, TranscribeResult } from '@merkur/whisper-wasm';
import {
  APPEND_OPEN,
  appendSamples,
  cancelUtterance,
  createPcmChannel,
  endUtterance,
  openUtterance,
  type PcmChannel,
  utteranceId,
} from './pcm-channel';
import { WHISPER_SAMPLE_RATE } from './resampler';
import {
  createWhisperDecoder,
  type DecoderRuntime,
  SPEECH_LEAD_SAMPLES,
  SPEECH_TAIL_SAMPLES,
  WHISPER_MIN_SAMPLES,
  WHISPER_WINDOW_SAMPLES,
} from './voice-decoder';
import type { PartialTranscript, UtteranceContext } from './voice-worker-protocol';

interface Call {
  readonly options: TranscribeOptions;
  readonly first: number;
  readonly last: number;
}

type Script = (
  call: Call,
  pcm: Float32Array,
  shouldAbort: () => boolean,
) => TranscribeResult | undefined;

/** Silero's chunk, as the shim reports it. */
const CHUNK = 512;

/**
 * The fake VAD hears speech from the first sample at or past `speechFrom`,
 * and names that sample as the onset; sample values are their own index
 * (`speak`). It hears speech stop at each of `pauses`, once fed past it, until
 * the audio reaches the pause's `resumes`.
 */
interface Pause {
  readonly end: number;
  readonly resumes: number;
}

function fakeRuntime(script?: Script, speechFrom = 0, pauses: readonly Pause[] = []) {
  let buffer = new Float32Array(0);
  let onset = -1;
  let fed = 0;
  const calls: Call[] = [];
  const scans: Array<{ readonly first: number; readonly samples: number; readonly last: boolean }> =
    [];
  const runtime: DecoderRuntime = {
    pcm(samples) {
      if (buffer.length < samples) buffer = new Float32Array(samples);
      return buffer.subarray(0, samples);
    },
    speechChunk: CHUNK,
    resetSpeech() {
      onset = -1;
      fed = 0;
    },
    feedSpeech(samples, last) {
      if (!last && samples % CHUNK !== 0) throw new Error('a partial chunk before the end');
      scans.push({ first: buffer[0] ?? Number.NaN, samples, last });
      if (onset < 0) {
        const heard = buffer.subarray(0, samples).find((sample) => sample >= speechFrom);
        if (heard !== undefined) onset = heard;
      }
      fed += samples;
      return onset;
    },
    speechRunStart: () => -1,
    speechEnd: () => pauses.find(({ end, resumes }) => fed > end && fed <= resumes)?.end ?? -1,
    transcribe(options, shouldAbort) {
      const call = {
        options,
        first: buffer[0] ?? Number.NaN,
        last: buffer[options.samples - 1] ?? Number.NaN,
      };
      calls.push(call);
      const text = ` ${options.partial ? 'partial' : 'final'}:${options.samples}`;
      return (
        script?.(call, buffer, shouldAbort) ?? {
          kind: 'text',
          text,
          segments: options.segmented ? [{ text, endSample: options.samples }] : [],
        }
      );
    },
  };
  return { runtime, calls, scans };
}

/** A prose utterance's context; its vocabulary is Whisper's prompt as it stands. */
function prose(vocabulary: string): UtteranceContext {
  return { mode: 'prose', vocabulary };
}

/** Sample values are their own absolute index, so a window is checkable by its ends. */
function speak(channel: PcmChannel, from: number, count: number): void {
  const chunk = new Float32Array(count);
  for (let index = 0; index < count; index += 1) chunk[index] = from + index;
  appendSamples(channel, chunk, count, 0.5);
}

/** A partial pass's result from its segments, each `[text, endSample]`. */
function pass(...segments: Array<readonly [string, number]>): TranscribeResult {
  return {
    kind: 'text',
    text: segments.map(([text]) => text).join(''),
    segments: segments.map(([text, endSample]) => ({ text, endSample })),
  };
}

function harness(script?: Script, speechFrom = 0, pauses: readonly Pause[] = []) {
  const channel = createPcmChannel();
  const { runtime, calls, scans } = fakeRuntime(script, speechFrom, pauses);
  const transcripts: PartialTranscript[] = [];
  const partials: string[] = [];
  const finals: Array<{ utterance: number; text: string }> = [];
  const fixedFinals: string[] = [];
  const decoder = createWhisperDecoder(
    channel,
    runtime,
    {
      partial: (_utterance, transcript) => {
        transcripts.push(transcript);
        partials.push(transcript.tentative);
      },
      final: (utterance, fixed, tail) => {
        fixedFinals.push(fixed);
        finals.push({ utterance, text: fixed + tail });
      },
    },
    { partialThreads: 3, finalThreads: 4, finalBeamSize: 5 },
  );
  const running = decoder.run();
  async function settle(): Promise<void> {
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  async function stop(): Promise<void> {
    decoder.stop();
    openUtterance(channel);
    await running;
  }
  return {
    channel,
    decoder,
    calls,
    scans,
    transcripts,
    partials,
    finals,
    fixedFinals,
    settle,
    stop,
  };
}

describe('voice decoder', () => {
  test('decodes nothing until the utterance prompt arrives', async () => {
    const h = harness();
    const id = openUtterance(h.channel);
    speak(h.channel, 0, 8_000);
    await h.settle();
    expect(h.calls).toHaveLength(0);
    h.decoder.setContext(id, prose('git status\n'));
    await h.settle();
    expect(h.calls[0]?.options).toMatchObject({
      partial: true,
      segmented: true,
      threads: 3,
      beamSize: 1,
      prompt: 'git status\n',
      samples: 8_000,
    });
    expect(h.partials).toEqual(['partial:8000']);
    await h.stop();
  });

  test('a commit decodes the exact utterance on every thread with the final profile', async () => {
    const h = harness();
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 16_000);
    await h.settle();
    speak(h.channel, 16_000, 4_000);
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    const final = h.calls.at(-1);
    expect(final?.options).toMatchObject({ partial: false, threads: 4, beamSize: 5 });
    expect(final?.options.samples).toBe(20_000);
    expect(final?.first).toBe(0);
    expect(final?.last).toBe(19_999);
    expect(h.finals).toEqual([{ utterance: id, text: ' final:20000' }]);
    await h.stop();
  });

  test('a window shorter than 100 ms is padded with silence, never dropped', async () => {
    const h = harness();
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 1, 400);
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    const final = h.calls.at(-1);
    expect(final?.options.samples).toBe(WHISPER_MIN_SAMPLES);
    expect(final?.last).toBe(0);
    expect(h.finals).toHaveLength(1);
    await h.stop();
  });

  test('a cancel yields no final', async () => {
    const h = harness();
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 8_000);
    await h.settle();
    cancelUtterance(h.channel);
    await h.settle();
    expect(h.finals).toHaveLength(0);
    await h.stop();
  });

  test('a commit aborts the running partial, and the final follows at once', async () => {
    let channel: PcmChannel | undefined;
    const h = harness((call, _pcm, shouldAbort) => {
      if (!call.options.partial || channel === undefined) return undefined;
      endUtterance(channel, utteranceId(channel));
      return shouldAbort() ? { kind: 'aborted' } : undefined;
    });
    channel = h.channel;
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 8_000);
    await h.settle();
    expect(h.partials).toHaveLength(0);
    expect(h.finals).toEqual([{ utterance: id, text: ' final:8000' }]);
    await h.stop();
  });

  const QUIET_AFTER_20_000: readonly Pause[] = [{ end: 20_000, resumes: Number.POSITIVE_INFINITY }];

  test('a pass in a pause is the final: a commit inserts its text and decodes nothing more', async () => {
    const h = harness(undefined, 0, QUIET_AFTER_20_000);
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 24_000);
    await h.settle();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.options).toMatchObject({ threads: 4, samples: 24_000 });
    expect(h.transcripts.at(-1)).toEqual({ fixed: '', agreed: 'final:24000', tentative: '' });
    // The pause goes on: Silero hears it, Whisper does not.
    speak(h.channel, 24_000, 40_000);
    await h.settle();
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    expect(h.calls).toHaveLength(1);
    expect(h.finals).toEqual([{ utterance: id, text: ' final:24000' }]);
    await h.stop();
  });

  test('a commit during a pass in a pause waits for that pass instead of starting another', async () => {
    let channel: PcmChannel | undefined;
    const h = harness(
      (_call, _pcm, shouldAbort) => {
        if (channel === undefined) return undefined;
        speak(channel, 24_000, 3_000);
        endUtterance(channel, utteranceId(channel));
        return shouldAbort() ? { kind: 'aborted' } : undefined;
      },
      0,
      QUIET_AFTER_20_000,
    );
    channel = h.channel;
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 24_000);
    await h.settle();
    expect(h.calls).toHaveLength(1);
    expect(h.finals).toEqual([{ utterance: id, text: ' final:24000' }]);
    // Silero heard the audio after the pass started, up to the commit.
    expect(h.scans.at(-1)?.last).toBe(true);
    await h.stop();
  });

  test('speech after the pause a pass started in is decoded, never dropped', async () => {
    let channel: PcmChannel | undefined;
    const h = harness(
      (call, _pcm, shouldAbort) => {
        // The pass in the pause: speech resumes and the user commits while it runs.
        if (channel === undefined || call.options.samples !== 24_000) return undefined;
        speak(channel, 24_000, 8_000);
        endUtterance(channel, utteranceId(channel));
        return shouldAbort() ? { kind: 'aborted' } : undefined;
      },
      0,
      [{ end: 20_000, resumes: 26_000 }],
    );
    channel = h.channel;
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 24_000);
    await h.settle();
    expect(h.finals).toEqual([{ utterance: id, text: ' final:32000' }]);
    await h.stop();
  });

  test('a pass started in speech gives way when the speech ends, and one started in a pause does not', async () => {
    let channel: PcmChannel | undefined;
    const aborts: boolean[] = [];
    const h = harness(
      (_call, _pcm, shouldAbort) => {
        if (channel === undefined) return undefined;
        // The first pass sees the speech end, the second sees it resume.
        speak(channel, aborts.length === 0 ? 16_000 : 24_000, 8_000);
        const aborted = shouldAbort();
        aborts.push(aborted);
        channel = aborts.length < 2 ? channel : undefined;
        return aborted ? { kind: 'aborted' } : undefined;
      },
      0,
      [{ end: 20_000, resumes: 26_000 }],
    );
    channel = h.channel;
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 16_000);
    await h.settle();
    expect(aborts).toEqual([true, false]);
    expect(h.calls.map((call) => [call.options.samples, call.options.threads])).toEqual([
      [16_000, 3],
      [24_000, 4],
      [32_000, 3],
    ]);
    await h.stop();
  });

  test('a pass told to stop stays stopped when speech resumes before it has', async () => {
    let channel: PcmChannel | undefined;
    const answers: boolean[] = [];
    const h = harness(
      (_call, _pcm, shouldAbort) => {
        if (channel === undefined || answers.length > 0) return undefined;
        speak(channel, 16_000, 8_000);
        answers.push(shouldAbort());
        speak(channel, 24_000, 8_000);
        answers.push(shouldAbort());
        return { kind: 'aborted' };
      },
      0,
      [{ end: 20_000, resumes: 26_000 }],
    );
    channel = h.channel;
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 16_000);
    await h.settle();
    expect(answers).toEqual([true, true]);
    await h.stop();
  });

  test('a second pause is not the one an earlier pass started in', async () => {
    const h = harness(undefined, 0, [
      { end: 20_000, resumes: 26_000 },
      { end: 40_000, resumes: Number.POSITIVE_INFINITY },
    ]);
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 24_000);
    await h.settle();
    speak(h.channel, 24_000, 20_000);
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    expect(h.finals).toEqual([{ utterance: id, text: ' final:44000' }]);
    await h.stop();
  });

  test('a final reads one tail of a pause, not all of it', async () => {
    const h = harness(undefined, 0, QUIET_AFTER_20_000);
    const id = openUtterance(h.channel);
    speak(h.channel, 0, 80_000);
    endUtterance(h.channel, utteranceId(h.channel));
    h.decoder.setContext(id, prose(''));
    await h.settle();
    expect(h.calls.map((call) => call.options.samples)).toEqual([20_000 + SPEECH_TAIL_SAMPLES]);
    await h.stop();
  });

  test('a long dictation slides on segment timestamps and keeps the fixed text', async () => {
    const boundary = 20 * WHISPER_SAMPLE_RATE;
    const h = harness((call) =>
      call.options.segmented
        ? {
            kind: 'text',
            text: ' one two',
            segments: [
              { text: ' one', endSample: boundary },
              { text: ' two', endSample: WHISPER_WINDOW_SAMPLES },
            ],
          }
        : undefined,
    );
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    const total = 45 * WHISPER_SAMPLE_RATE;
    speak(h.channel, 0, total);
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    const segmented = h.calls.filter((call) => call.options.segmented);
    expect(segmented[0]?.first).toBe(0);
    expect(segmented[0]?.options.samples).toBe(WHISPER_WINDOW_SAMPLES);
    const final = h.calls.at(-1);
    expect(final?.first).toBe(boundary);
    expect(final?.options.samples).toBe(total - boundary);
    expect(h.finals).toEqual([{ utterance: id, text: ` one final:${total - boundary}` }]);
    await h.stop();
  });

  test('a new utterance starts from a clean slate', async () => {
    const h = harness();
    const first = openUtterance(h.channel);
    h.decoder.setContext(first, prose(''));
    speak(h.channel, 0, 8_000);
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    const second = openUtterance(h.channel);
    h.decoder.setContext(second, prose(''));
    speak(h.channel, 0, 3_200);
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    expect(h.finals).toEqual([
      { utterance: first, text: ' final:8000' },
      { utterance: second, text: ' final:3200' },
    ]);
    await h.stop();
  });

  test('an utterance with no speech decodes nothing and ends with no text', async () => {
    const h = harness(undefined, Number.POSITIVE_INFINITY);
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 8_000);
    await h.settle();
    speak(h.channel, 8_000, 8_000);
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    expect(h.calls).toHaveLength(0);
    expect(h.partials).toHaveLength(0);
    expect(h.finals).toEqual([{ utterance: id, text: '' }]);
    await h.stop();
  });

  test('every sample is scanned once, in whole chunks until the end, and silence is never encoded', async () => {
    const onset = 40_000;
    const h = harness(undefined, onset);
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 32_000);
    await h.settle();
    expect(h.calls).toHaveLength(0);
    speak(h.channel, 32_000, 16_000);
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    const whole = Math.floor(32_000 / CHUNK) * CHUNK;
    expect(h.scans).toEqual([
      { first: 0, samples: whole, last: false },
      { first: whole, samples: 48_000 - whole, last: true },
    ]);
    // Whisper reads one lead before the onset, and nothing earlier.
    const final = h.calls.at(-1);
    expect(final?.first).toBe(onset - SPEECH_LEAD_SAMPLES);
    expect(final?.options.samples).toBe(48_000 - (onset - SPEECH_LEAD_SAMPLES));
    expect(h.finals).toHaveLength(1);
    await h.stop();
  });

  test('a window of one segment restarts where it ended, so nothing after it is skipped', async () => {
    const boundary = 12 * WHISPER_SAMPLE_RATE;
    const h = harness((call) =>
      call.options.segmented
        ? {
            kind: 'text',
            text: ' one',
            segments: [{ text: ' one', endSample: boundary }],
          }
        : undefined,
    );
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    const total = 35 * WHISPER_SAMPLE_RATE;
    speak(h.channel, 0, total);
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    const final = h.calls.at(-1);
    expect(final?.first).toBe(boundary);
    expect(final?.options.samples).toBe(total - boundary);
    expect(h.finals).toEqual([{ utterance: id, text: ` one final:${total - boundary}` }]);
    await h.stop();
  });

  test('the window the decoder moved past is free for the microphone to record over', async () => {
    const boundary = 20 * WHISPER_SAMPLE_RATE;
    const h = harness((call) =>
      call.options.segmented
        ? {
            kind: 'text',
            text: ' one two',
            segments: [
              { text: ' one', endSample: boundary },
              { text: ' two', endSample: WHISPER_WINDOW_SAMPLES },
            ],
          }
        : undefined,
    );
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 40 * WHISPER_SAMPLE_RATE);
    await h.settle();
    // The partial slid the window to 20 s, so 60 s past it fits; 35 s more
    // than the 40 s written would not fit a ring counted from the start.
    const more = new Float32Array(35 * WHISPER_SAMPLE_RATE);
    expect(appendSamples(h.channel, more, more.length, 0)).toBe(APPEND_OPEN);
    await h.stop();
  });

  test('agreed segments before the last are fixed, and later decodes start where they end', async () => {
    const passes: TranscribeResult[] = [
      pass([' Hello there.', 25_000], [' How', 48_000]),
      pass([' Hello there.', 26_000], [' How are', 64_000]),
    ];
    const h = harness((call) => (call.options.partial ? passes.shift() : undefined));
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose('style\n'));
    speak(h.channel, 0, 48_000);
    await h.settle();
    expect(h.transcripts.at(-1)).toEqual({
      fixed: '',
      agreed: '',
      tentative: 'Hello there. How',
    });
    speak(h.channel, 48_000, 16_000);
    await h.settle();
    expect(h.transcripts.at(-1)).toEqual({
      fixed: ' Hello there.',
      agreed: 'How',
      tentative: 'are',
    });
    speak(h.channel, 64_000, 8_000);
    await h.settle();
    // The next pass reads only the audio after the cut, conditioned on the fixed text.
    const third = h.calls[2];
    expect(third?.first).toBe(26_000);
    expect(third?.options.prompt).toBe('style\n Hello there.');
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    const final = h.calls.at(-1);
    expect(final?.options).toMatchObject({ partial: false, prompt: 'style\n Hello there.' });
    expect(final?.first).toBe(26_000);
    expect(final?.options.samples).toBe(72_000 - 26_000);
    expect(h.fixedFinals).toEqual([' Hello there.']);
    expect(h.finals).toEqual([{ utterance: id, text: ` Hello there. final:${72_000 - 26_000}` }]);
    await h.stop();
  });

  test('agreement on the last segment alone fixes nothing', async () => {
    const h = harness((call) => (call.options.partial ? pass([' Hello', 8_000]) : undefined));
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 16_000);
    await h.settle();
    speak(h.channel, 16_000, 16_000);
    await h.settle();
    expect(h.transcripts.at(-1)).toEqual({ fixed: '', agreed: 'Hello', tentative: '' });
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    expect(h.calls.at(-1)?.first).toBe(0);
    expect(h.fixedFinals).toEqual(['']);
    await h.stop();
  });

  test('a segment boundary past the decoded audio cuts nowhere', async () => {
    const beyond = pass([' Hello there.', 50_000], [' How', 60_000]);
    const h = harness((call) => (call.options.partial ? beyond : undefined));
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 40_000);
    await h.settle();
    speak(h.channel, 40_000, 8_000);
    await h.settle();
    expect(h.transcripts.at(-1)).toEqual({ fixed: '', agreed: 'Hello there. How', tentative: '' });
    expect(h.calls.at(-1)?.first).toBe(0);
    await h.stop();
  });

  test('a segment the passes disagree on stays in the window', async () => {
    const passes: TranscribeResult[] = [
      pass([' A b.', 16_000], [' c', 32_000]),
      pass([' A x.', 16_000], [' c d', 48_000]),
    ];
    const h = harness((call) => (call.options.partial ? passes.shift() : undefined));
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 32_000);
    await h.settle();
    speak(h.channel, 32_000, 16_000);
    await h.settle();
    expect(h.transcripts.at(-1)).toEqual({ fixed: '', agreed: 'A', tentative: 'x. c d' });
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    expect(h.calls.at(-1)?.first).toBe(0);
    await h.stop();
  });

  test('a long silence never slides the window into invented text', async () => {
    const h = harness(undefined, Number.POSITIVE_INFINITY);
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, prose(''));
    speak(h.channel, 0, 45 * WHISPER_SAMPLE_RATE);
    endUtterance(h.channel, utteranceId(h.channel));
    await h.settle();
    expect(h.calls).toHaveLength(0);
    expect(h.finals).toEqual([{ utterance: id, text: '' }]);
    await h.stop();
  });
});
