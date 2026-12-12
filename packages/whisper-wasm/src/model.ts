/**
 * The models voice input ships, named once for the build (which fetches,
 * verifies and serves them) and the browser (which downloads them into OPFS
 * and verifies them again).
 */
export interface VoiceModel {
  /** The OPFS file and the served file name; content-addressed by its digest. */
  readonly file: string;
  readonly sha256: string;
  readonly bytes: number;
  /** Where the build fetches it from. The browser only ever fetches the app's own `/models/`. */
  readonly upstream: string;
}

/**
 * The recogniser: FUTO's small.en fine-tuned for a shortened encoder window
 * (whisper-acft, Apache-2.0, from OpenAI's Whisper, MIT), in FUTO's whisper.cpp
 * q8_0 build. The fine-tuning is what lets the shim encode only the utterance
 * instead of 30 s: stock Whisper over a shortened window repeats itself.
 * English-only (`.en`): at a given size it is more accurate and faster for
 * English than the multilingual model. small.en makes about 40% fewer word
 * errors than base.en on read and noisy speech alike (docs/voice-input.md).
 */
export const VOICE_MODEL: VoiceModel = {
  file: 'whisper-small.en-acft-q8_0-58fbe949.bin',
  sha256: '58fbe949992dafed917590d58bc12ca577b08b9957f0b3e0d7ee71b64bed3aa8',
  bytes: 264_477_561,
  upstream: 'https://voiceinput.futo.org/VoiceInput/small_en_acft_q8_0.bin',
};

/**
 * Whether anything was said: Silero VAD v6.2.0 (MIT), in ggml-org's
 * conversion for whisper.cpp, at a pinned revision. Whisper turns silence into
 * words, and the recogniser's own no-speech probability does not flag it.
 */
export const VOICE_VAD_MODEL: VoiceModel = {
  file: 'whisper-vad-silero-v6.2.0-2aa269b7.bin',
  sha256: '2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987',
  bytes: 885_098,
  upstream:
    'https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin',
};

/** Everything voice input downloads, in the order it is installed. */
export const VOICE_MODELS: readonly VoiceModel[] = [VOICE_MODEL, VOICE_VAD_MODEL];

/** The one download the user is offered: every model together. */
export const VOICE_MODELS_BYTES = VOICE_MODELS.reduce((total, model) => total + model.bytes, 0);

/** Same-origin path the app serves a model at, immutable. */
export function voiceModelPath(model: VoiceModel): string {
  return `/models/${model.file}`;
}
