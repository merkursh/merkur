// The Emscripten build outputs, `pkg/whisper-wasm.js` and `pkg/whisper-wasm-gpu.js`
// (`//tools/bazel/wasm/whisper-wasm:pkg`): one factory shape for both modules.
import type { WhisperFactory } from './index';

declare const createWhisperModule: WhisperFactory;
export default createWhisperModule;
