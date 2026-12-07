/** Messages on the capture worklet's port. Rare edges only; samples cross shared memory. */

export const VOICE_CAPTURE_PROCESSOR = 'merkur-voice-capture';

export type MainToCapture =
  | { readonly kind: 'channel'; readonly buffer: SharedArrayBuffer }
  /**
   * End this utterance after the quantum being rendered now. Named, so a stop
   * still queued when its utterance was cancelled cannot end the next one.
   */
  | { readonly kind: 'stop'; readonly utterance: number };

export type CaptureToMain =
  /** The microphone delivered the utterance's first audio: the real "speak now". */
  | { readonly kind: 'first-sample'; readonly utterance: number }
  | { readonly kind: 'ended'; readonly utterance: number };
