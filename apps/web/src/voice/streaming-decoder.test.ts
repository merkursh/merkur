import { describe, expect, test } from 'bun:test';
import {
  appendSamples,
  cancelUtterance,
  createPcmChannel,
  endUtterance,
  openUtterance,
  PCM_CAPACITY,
  type PcmChannel,
} from './pcm-channel';
import { WHISPER_SAMPLE_RATE } from './resampler';
import {
  createStreamingDecoder,
  STREAM_LEAD_SAMPLES,
  STREAM_TAIL_SAMPLES,
  type StreamingDecoderRuntime,
} from './streaming-decoder';
import type { PartialTranscript, UtteranceContext } from './voice-worker-protocol';

/** Silero's chunk, as the shim reports it. */
const CHUNK = 512;
/** The recogniser's chunk, 560 ms, and how far behind the audio it writes a word. */
const STEP = 8_960;
const BEHIND = 5_000;

const PROSE: UtteranceContext = { mode: 'prose', vocabulary: 'Elysia Redis' };

interface Pause {
  readonly end: number;
  readonly resumes: number;
}

/**
 * Sample values are their own absolute index plus one (`speak`), so what was fed
 * is checkable and padding is zero. The fake Silero hears speech from
 * `speechFrom` and stops at each pause once past it. The fake recogniser writes
 * one word per chunk and can still change the last two.
 */
function harness(
  options: {
    readonly speechFrom?: number;
    readonly pauses?: readonly Pause[];
    readonly onFeed?: () => void;
  } = {},
) {
  const { speechFrom = 0, pauses = [] } = options;
  const channel = createPcmChannel();
  let buffer = new Float32Array(0);
  let scanned = 0;
  let fed: number[] = [];
  let finished = false;
  const opened: Array<{ words: string; command: boolean }> = [];
  const feeds: Array<{ first: number; samples: number; threads: number }> = [];
  const finishes: Array<{ end: number; heard: boolean }> = [];
  const pauseAt = (): Pause | undefined =>
    pauses.find(({ end, resumes }) => scanned > end && scanned <= resumes);
  const chunks = (): number => Math.floor(fed.length / STEP);
  const words = (count: number): string =>
    Array.from({ length: count }, (_, index) => `w${index}`).join(' ');
  const heard = (end: number): boolean => chunks() * STEP >= end + BEHIND;
  const runtime: StreamingDecoderRuntime = {
    pcm(samples) {
      if (buffer.length < samples) buffer = new Float32Array(samples);
      return buffer.subarray(0, samples);
    },
    speechChunk: CHUNK,
    resetSpeech() {
      scanned = 0;
    },
    feedSpeech(samples) {
      scanned += samples;
      return scanned > speechFrom ? speechFrom : -1;
    },
    speechRunStart() {
      if (scanned <= speechFrom || pauseAt() !== undefined) return -1;
      return pauses.findLast(({ resumes }) => scanned > resumes)?.resumes ?? speechFrom;
    },
    speechEnd: () => pauseAt()?.end ?? -1,
    step: () => STEP,
    open(vocabulary, command) {
      opened.push({ words: vocabulary, command });
      fed = [];
      finished = false;
    },
    feed(samples, threads) {
      const before = chunks();
      feeds.push({ first: buffer[0] ?? Number.NaN, samples, threads });
      for (const sample of buffer.subarray(0, samples)) fed.push(sample);
      options.onFeed?.();
      return chunks() > before;
    },
    heard,
    finish(end) {
      finishes.push({ end, heard: heard(end) });
      finished = true;
    },
    text: () => (finished ? `${words(chunks())} end.` : words(chunks())),
    fixedText: () => words(Math.max(0, chunks() - 2)),
  };
  const partials: PartialTranscript[] = [];
  const finals: Array<{ utterance: number; fixed: string; tail: string }> = [];
  const decoder = createStreamingDecoder(
    channel,
    runtime,
    {
      partial: (_utterance, transcript) => partials.push(transcript),
      final: (utterance, fixed, tail) => finals.push({ utterance, fixed, tail }),
    },
    { partialThreads: 2, finalThreads: 3 },
  );
  const running = decoder.run();
  return {
    channel,
    decoder,
    opened,
    feeds,
    finishes,
    partials,
    finals,
    fed: () => fed,
    async settle(): Promise<void> {
      for (let turn = 0; turn < 40; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
    async stop(): Promise<void> {
      decoder.stop();
      openUtterance(channel);
      await running;
    },
  };
}

function speak(channel: PcmChannel, from: number, count: number): void {
  const chunk = new Float32Array(count);
  for (let index = 0; index < count; index += 1) chunk[index] = from + index + 1;
  appendSamples(channel, chunk, count, 0.5);
}

/** `[from, to)` as `speak` wrote it. */
function spoken(from: number, to: number): number[] {
  return Array.from({ length: to - from }, (_, index) => from + index + 1);
}

describe('streaming decoder', () => {
  test('hears nothing until the context arrives, then starts with its words and mode', async () => {
    const h = harness();
    const id = openUtterance(h.channel);
    speak(h.channel, 0, 8_000);
    await h.settle();
    expect(h.opened).toEqual([]);
    h.decoder.setContext(id, { mode: 'command', vocabulary: 'git' });
    await h.settle();
    expect(h.opened).toEqual([{ words: 'git', command: true }]);
    await h.stop();
  });

  test('an utterance without speech reaches no recogniser and ends empty', async () => {
    const h = harness({ speechFrom: Number.POSITIVE_INFINITY });
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, PROSE);
    speak(h.channel, 0, 3 * WHISPER_SAMPLE_RATE);
    await h.settle();
    endUtterance(h.channel, id);
    await h.settle();
    expect(h.opened).toEqual([]);
    expect(h.partials).toEqual([]);
    expect(h.finals).toEqual([{ utterance: id, fixed: '', tail: '' }]);
    await h.stop();
  });

  test('speech at once is given its lead as silence, and every sample is fed once', async () => {
    const h = harness();
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, PROSE);
    const total = 4 * WHISPER_SAMPLE_RATE;
    for (let at = 0; at < total; at += 1_000) {
      speak(h.channel, at, 1_000);
      if (at % 8_000 === 0) await h.settle();
    }
    endUtterance(h.channel, id);
    await h.settle();
    expect(
      h
        .fed()
        .slice(0, STREAM_LEAD_SAMPLES)
        .every((sample) => sample === 0),
    ).toBe(true);
    expect(h.fed().slice(STREAM_LEAD_SAMPLES)).toEqual(spoken(0, total));
    expect(h.feeds.slice(1).every(({ samples }) => samples <= STEP)).toBe(true);
    expect(h.finishes).toEqual([{ end: STREAM_LEAD_SAMPLES + total, heard: false }]);
    await h.stop();
  });

  test('speech after a silence starts one lead before its onset', async () => {
    const speechFrom = 5 * WHISPER_SAMPLE_RATE;
    const h = harness({ speechFrom });
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, PROSE);
    speak(h.channel, 0, speechFrom + 8_000);
    await h.settle();
    expect(h.fed()).toEqual(spoken(speechFrom - STREAM_LEAD_SAMPLES, speechFrom + 8_000));
    await h.stop();
  });

  test('partials split what can no longer change, and the final extends it', async () => {
    const h = harness();
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, PROSE);
    speak(h.channel, 0, 4 * STEP);
    await h.settle();
    const last = h.partials.at(-1);
    expect(last).toEqual({ fixed: 'w0 w1 w2', agreed: '', tentative: 'w3 w4' });
    expect(h.feeds.every(({ threads }) => threads === 2)).toBe(true);
    endUtterance(h.channel, id);
    await h.settle();
    expect(h.finals).toEqual([{ utterance: id, fixed: 'w0 w1 w2', tail: ' w3 w4 end.' }]);
    await h.stop();
  });

  test('a commit in a pause the recogniser has heard decodes nothing', async () => {
    const end = 2 * WHISPER_SAMPLE_RATE;
    const h = harness({ pauses: [{ end, resumes: Number.POSITIVE_INFINITY }] });
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, PROSE);
    speak(h.channel, 0, end + 2 * WHISPER_SAMPLE_RATE);
    await h.settle();
    expect(h.partials.at(-1)?.tentative).toBe('');
    expect(h.partials.at(-1)?.agreed).not.toBe('');
    const fed = h.feeds.length;
    endUtterance(h.channel, id);
    await h.settle();
    expect(h.feeds).toHaveLength(fed);
    expect(h.finishes).toEqual([{ end: STREAM_LEAD_SAMPLES + end, heard: true }]);
    expect(h.finals).toHaveLength(1);
    await h.stop();
  });

  test('a long pause is heard for one tail, and the speech after it from one lead', async () => {
    const end = 2 * WHISPER_SAMPLE_RATE;
    const resumes = 20 * CHUNK * 16;
    const h = harness({ pauses: [{ end, resumes }] });
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, PROSE);
    speak(h.channel, 0, resumes);
    await h.settle();
    const heardTo = end + STREAM_TAIL_SAMPLES;
    expect(h.fed().slice(STREAM_LEAD_SAMPLES)).toEqual(spoken(0, heardTo));
    speak(h.channel, resumes, 8_000);
    endUtterance(h.channel, id);
    await h.settle();
    expect(h.fed().slice(STREAM_LEAD_SAMPLES)).toEqual([
      ...spoken(0, heardTo),
      ...spoken(resumes - STREAM_LEAD_SAMPLES, resumes + 8_000),
    ]);
    await h.stop();
  });

  test('a dictation longer than the ring is heard whole', async () => {
    const h = harness();
    const id = openUtterance(h.channel);
    h.decoder.setContext(id, PROSE);
    const total = PCM_CAPACITY + 10 * WHISPER_SAMPLE_RATE;
    for (let at = 0; at < total; at += WHISPER_SAMPLE_RATE) {
      speak(h.channel, at, WHISPER_SAMPLE_RATE);
      await h.settle();
    }
    endUtterance(h.channel, id);
    await h.settle();
    expect(h.fed()).toHaveLength(STREAM_LEAD_SAMPLES + total);
    await h.stop();
  }, 20_000);

  test('a cancel stops a final that is still behind, and the next utterance starts afresh', async () => {
    let cancelAt = -1;
    let fedCount = 0;
    const h = harness({
      onFeed: () => {
        fedCount += 1;
        if (fedCount === cancelAt) cancelUtterance(h.channel);
      },
    });
    const id = openUtterance(h.channel);
    speak(h.channel, 0, 10 * STEP);
    endUtterance(h.channel, id);
    cancelAt = 3;
    h.decoder.setContext(id, PROSE);
    await h.settle();
    expect(h.feeds).toHaveLength(3);
    expect(h.finals).toEqual([]);
    const next = openUtterance(h.channel);
    h.decoder.setContext(next, PROSE);
    speak(h.channel, 0, 8_000);
    endUtterance(h.channel, next);
    await h.settle();
    expect(h.finals.map(({ utterance }) => utterance)).toEqual([next]);
    await h.stop();
  });
});
