// The Emscripten build output `pkg/whisper-wasm.js` (`//tools/bazel/wasm/whisper-wasm:pkg`).
import type { WhisperModule } from './index';
import type { ModuleFactory } from './speech';

declare const createVoiceModule: ModuleFactory<WhisperModule>;
export default createVoiceModule;
