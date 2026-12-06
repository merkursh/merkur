/**
 * The one Whisper model voice input ships, named once for the build (which
 * fetches, verifies and serves it) and the browser (which downloads it into
 * OPFS and verifies it again).
 *
 * English-only (`.en`): at a given size it is more accurate and faster for
 * English than the multilingual model. Which size and quantisation is the
 * model-choice experiment's to decide: the lowest error rate whose final decode
 * stays inside the latency budget on the owner's iPhone.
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
  file: 'whisper-base.en-q5_1-4baf70dd.bin',
  sha256: '4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f',
  bytes: 59_721_011,
  upstream: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en-q5_1.bin',
};

/** Same-origin path the app serves the model at, immutable. */
export const VOICE_MODEL_PATH = `/models/${VOICE_MODEL.file}`;
