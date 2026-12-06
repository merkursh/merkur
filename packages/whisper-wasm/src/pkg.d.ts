// The Emscripten build output, `pkg/whisper-wasm.js` (`scripts/build-whisper-wasm.ts`).
import type { WhisperFactory } from './index';

declare const createWhisperModule: WhisperFactory;
export default createWhisperModule;
