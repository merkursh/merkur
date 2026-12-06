/**
 * The voice capture processor, on the audio rendering thread.
 *
 * Per 128-frame quantum: mix to mono, resample to 16 kHz, append to the shared
 * PCM channel and publish the peak for the meter. Allocation-free after the
 * channel arrives. The realm has no `fetch`, `XMLHttpRequest` or `WebSocket`,
 * so audio leaving the device from here is not expressible.
 *
 * Two edges cross the port, both rare: `first-sample` once per utterance, the
 * real "speak now" signal (the microphone is delivering audio, not merely
 * granted), and `ended` once the stop request has been applied. A stop is
 * handled between quanta, so the utterance ends exactly after the last quantum
 * the audio thread rendered before the user let go.
 */

import {
  appendSamples,
  endUtterance,
  type PcmChannel,
  pcmChannelFrom,
  snapshotUtterance,
  UTTERANCE_OPEN,
} from './pcm-channel';
import { createResampler } from './resampler';
import {
  type CaptureToMain,
  type MainToCapture,
  VOICE_CAPTURE_PROCESSOR,
} from './voice-capture-protocol';

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(
  name: string,
  processor: new () => AudioWorkletProcessor & {
    process(inputs: Float32Array[][]): boolean;
  },
): void;

const resampler = createResampler(sampleRate);
const mono = new Float32Array(128);
const resampled = new Float32Array(resampler.maxOutput(128));

class VoiceCaptureProcessor extends AudioWorkletProcessor {
  private channel: PcmChannel | null = null;
  /** The utterance this processor last saw open; a new id resets the filter. */
  private utterance = 0;
  private announced = 0;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<MainToCapture>) => {
      const message = event.data;
      if (message.kind === 'channel') {
        this.channel = pcmChannelFrom(message.buffer);
        return;
      }
      if (this.channel === null) return;
      endUtterance(this.channel);
      this.post({ kind: 'ended', utterance: snapshotUtterance(this.channel).utterance });
    };
  }

  process(inputs: Float32Array[][]): boolean {
    const channel = this.channel;
    const input = inputs[0];
    if (channel === null || input === undefined || input.length === 0) return true;
    const snapshot = snapshotUtterance(channel);
    if (snapshot.state !== UTTERANCE_OPEN) return true;
    if (snapshot.utterance !== this.utterance) {
      this.utterance = snapshot.utterance;
      resampler.reset();
    }

    const frames = input[0]?.length ?? 0;
    const source = input.length === 1 ? input[0] : mixToMono(input, frames);
    if (source === undefined) return true;
    let peak = 0;
    for (let index = 0; index < frames; index += 1) {
      const magnitude = Math.abs(source[index] ?? 0);
      if (magnitude > peak) peak = magnitude;
    }
    const count = resampler.process(
      frames === source.length ? source : source.subarray(0, frames),
      resampled,
      0,
      resampled.length,
    );
    if (appendSamples(channel, resampled, count, peak) && this.announced !== snapshot.utterance) {
      this.announced = snapshot.utterance;
      this.post({ kind: 'first-sample', utterance: snapshot.utterance });
    }
    return true;
  }

  private post(message: CaptureToMain): void {
    this.port.postMessage(message);
  }
}

function mixToMono(input: Float32Array[], frames: number): Float32Array {
  const scale = 1 / input.length;
  for (let index = 0; index < frames; index += 1) {
    let sum = 0;
    for (const channelData of input) sum += channelData[index] ?? 0;
    mono[index] = sum * scale;
  }
  return mono.subarray(0, frames);
}

registerProcessor(VOICE_CAPTURE_PROCESSOR, VoiceCaptureProcessor);
