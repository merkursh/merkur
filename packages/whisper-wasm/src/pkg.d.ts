// The Emscripten build output, `pkg/whisper-wasm.js` (`//tools/bazel/wasm/whisper-wasm:pkg`).
import type { WhisperFactory } from './index';

declare const createWhisperModule: WhisperFactory;
export default createWhisperModule;
