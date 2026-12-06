/**
 * The one Whisper model voice input ships, named once for the build (which
 * fetches, verifies and serves it) and the browser (which downloads it into
 * OPFS and verifies it again).
 *
 * FUTO's base.en fine-tuned for a shortened encoder window (whisper-acft,
 * Apache-2.0, from OpenAI's Whisper, MIT), in FUTO's whisper.cpp q8_0 build.
 * The fine-tuning is what lets the shim encode only the utterance instead of
 * 30 s: stock Whisper over a shortened window repeats itself. English-only
 * (`.en`): at a given size it is more accurate and faster for English than the
 * multilingual model. The size is the lowest error rate whose final decode stays
 * inside the latency budget on the owner's iPhone (docs/voice-input.md).
 */
export interface VoiceModel {
  /** The OPFS file and the served file name; content-addressed by its digest. */
  readonly file: string;
  readonly sha256: string;
  readonly bytes: number;
  /** Where the build fetches it from. The browser only ever fetches the app's own `/models/`. */
  readonly upstream: string;
}

export const VOICE_MODEL: VoiceModel = {
  file: 'whisper-base.en-acft-q8_0-e9b4b7b8.bin',
  sha256: 'e9b4b7b81b8a28769e8aa9962aa39bb9f21b622cf6a63982e93f065ed5caf1c8',
  bytes: 81_781_811,
  upstream: 'https://voiceinput.futo.org/VoiceInput/base_en_acft_q8_0.bin',
};

/** Same-origin path the app serves the model at, immutable. */
export const VOICE_MODEL_PATH = `/models/${VOICE_MODEL.file}`;
