// The Emscripten build output `pkg/streaming-wasm.js` (`//tools/bazel/wasm/whisper-wasm:pkg`).
import type { ModuleFactory } from './speech';
import type { StreamingModule } from './streaming';

declare const createVoiceModule: ModuleFactory<StreamingModule>;
export default createVoiceModule;
