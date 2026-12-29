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
  /** Where Bazel fetches it from. The browser only ever fetches the app's own `/models/`. */
  readonly upstream: string;
}

/** The recogniser sizes voice input offers, smallest first. */
export type VoiceTier = 'small' | 'medium' | 'large';
export const VOICE_TIERS: readonly VoiceTier[] = ['small', 'medium', 'large'];

/** A recogniser, and what the voice worker runs it with. */
export interface VoiceRecogniser extends VoiceModel {
  /**
   * `whisper`, whisper.cpp over a window of the utterance, which its model must be
   * fine-tuned for (FUTO's whisper-acft: a stock decoder over a shortened window
   * repeats itself); or `streaming`, the recogniser of `src/nemotron.cpp`.
   */
  readonly engine: VoiceEngine;
}

export type VoiceEngine = 'whisper' | 'streaming';

/**
 * The recognisers, one per tier (docs/voice-input.md has the measurements).
 *
 * - `small` and `medium`: FUTO's base.en and small.en fine-tuned for a
 *   shortened encoder window (whisper-acft, Apache-2.0, from OpenAI's Whisper,
 *   MIT), in FUTO's whisper.cpp q8_0 builds. The fine-tuning is
 *   what lets the shim encode only the utterance instead of 30 s. English-only
 *   (`.en`): at a given size it is more accurate and faster for English than
 *   the multilingual model.
 * - `large`: NVIDIA's Nemotron speech streaming 0.6b (NVIDIA Open Model
 *   License) in NVIDIA's own q8_0 build. It encodes each sound once, as it is
 *   said, so the text is all but complete when the speech stops. English-only.
 */
export const VOICE_RECOGNISERS: Readonly<Record<VoiceTier, VoiceRecogniser>> = {
  small: {
    file: 'whisper-base.en-acft-q8_0-e9b4b7b8.bin',
    sha256: 'e9b4b7b81b8a28769e8aa9962aa39bb9f21b622cf6a63982e93f065ed5caf1c8',
    bytes: 81_781_811,
    upstream: 'https://voiceinput.futo.org/VoiceInput/base_en_acft_q8_0.bin',
    engine: 'whisper',
  },
  medium: {
    file: 'whisper-small.en-acft-q8_0-58fbe949.bin',
    sha256: '58fbe949992dafed917590d58bc12ca577b08b9957f0b3e0d7ee71b64bed3aa8',
    bytes: 264_477_561,
    upstream: 'https://voiceinput.futo.org/VoiceInput/small_en_acft_q8_0.bin',
    engine: 'whisper',
  },
  large: {
    file: 'nemotron-speech-streaming-en-0.6b-q8_0-d9a01898.gguf',
    sha256: 'd9a01898d2a611c8764e23a1c2f45e70bbd5a425dc4de93692ac951dd603812d',
    bytes: 699_872_960,
    upstream:
      'https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b/resolve/ebe59e5a817142986528bbbee5dba8db7b38ed50/nemotron-speech-streaming-en-0.6b.q8_0.gguf',
    engine: 'streaming',
  },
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

/** What one tier installs, in order: its recogniser, then the speech gate. */
export function voiceModelSet(tier: VoiceTier): readonly VoiceModel[] {
  return [VOICE_RECOGNISERS[tier], VOICE_VAD_MODEL];
}

/** One tier's download, every model of its set together. */
export function voiceModelSetBytes(tier: VoiceTier): number {
  return voiceModelSet(tier).reduce((total, model) => total + model.bytes, 0);
}

/** Every model file the app serves: each tier's recogniser and the speech gate. */
export const VOICE_MODELS: readonly VoiceModel[] = [
  ...VOICE_TIERS.map((tier) => VOICE_RECOGNISERS[tier]),
  VOICE_VAD_MODEL,
];

/** Same-origin path of the models' notice and licences (`notice.ts`). */
export const VOICE_NOTICE_PATH = '/legal/voice-notice.txt';

/** Same-origin path the app serves a model at, immutable. */
export function voiceModelPath(model: VoiceModel): string {
  return `/models/${model.file}`;
}
