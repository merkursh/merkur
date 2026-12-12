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

/** The recogniser sizes voice input offers, smallest first. */
export type VoiceTier = 'small' | 'medium' | 'large';
export const VOICE_TIERS: readonly VoiceTier[] = ['small', 'medium', 'large'];

/** A recogniser, and how the voice worker runs it. */
export interface VoiceRecogniser extends VoiceModel {
  /**
   * Which module runs it: `cpu`, whisper.cpp's CPU backend in every browser,
   * or `gpu`, its WebGPU backend, offered only where the browser gives a
   * WebGPU adapter with `shader-f16`.
   */
  readonly backend: 'cpu' | 'gpu';
  /**
   * The encoder window: `utterance` encodes only the speech plus a margin,
   * sound only for a model fine-tuned for it (FUTO's whisper-acft); `full` is
   * Whisper's fixed 30 s, which a stock model needs (a stock decoder over a
   * shortened window repeats itself).
   */
  readonly window: 'utterance' | 'full';
}

/**
 * The recognisers, one per tier (docs/voice-input.md has the measurements).
 *
 * - `small`: FUTO's small.en fine-tuned for a shortened encoder window
 *   (whisper-acft, Apache-2.0, from OpenAI's Whisper, MIT), in FUTO's
 *   whisper.cpp q8_0 build, on the CPU. The fine-tuning is what lets the shim
 *   encode only the utterance instead of 30 s. English-only (`.en`): at a given
 *   size it is more accurate and faster for English than the multilingual model.
 * - `medium` and `large`: OpenAI's Whisper (MIT) in ggml-org's quantised
 *   whisper.cpp builds, on WebGPU, over the full window.
 */
export const VOICE_RECOGNISERS: Readonly<Record<VoiceTier, VoiceRecogniser>> = {
  small: {
    file: 'whisper-small.en-acft-q8_0-58fbe949.bin',
    sha256: '58fbe949992dafed917590d58bc12ca577b08b9957f0b3e0d7ee71b64bed3aa8',
    bytes: 264_477_561,
    upstream: 'https://voiceinput.futo.org/VoiceInput/small_en_acft_q8_0.bin',
    backend: 'cpu',
    window: 'utterance',
  },
  medium: {
    file: 'whisper-medium.en-q5_0-76733e26.bin',
    sha256: '76733e26ad8fe1c7a5bf7531a9d41917b2adc0f20f2e4f5531688a8c6cd88eb0',
    bytes: 539_225_533,
    upstream:
      'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-medium.en-q5_0.bin',
    backend: 'gpu',
    window: 'full',
  },
  large: {
    file: 'whisper-large-v3-turbo-q5_0-39422170.bin',
    sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
    bytes: 574_041_195,
    upstream:
      'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin',
    backend: 'gpu',
    window: 'full',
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

/** Same-origin path the app serves a model at, immutable. */
export function voiceModelPath(model: VoiceModel): string {
  return `/models/${model.file}`;
}
