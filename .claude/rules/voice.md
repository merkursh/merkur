---
paths:
  - "apps/web/src/voice/**"
  - "apps/web/src/voice-worker.ts"
  - "apps/web/src/voice-model-worker.ts"
  - "apps/web/src/screens/VoiceDictationPanel.tsx"
  - "packages/whisper-wasm/**"
  - "tools/bazel/wasm/whisper-wasm/**"
---

# Voice input

Read `docs/voice-input.md` first. The owner's hard requirement: recognition happens on
the device, and that is enforced, not intended.

- Never use the Web Speech API, and never send audio, transcripts or prompt text anywhere:
  not to the server, the daemon, telemetry, logs or the WebTransport session.
- The voice worker and the whisper module are served with `connect-src 'none'`
  (`VOICE_REALM_ASSET_PATTERN` in `apps/server/src/http/web-ui.ts`). A renamed entry or a
  new realm that holds audio must match it; only `voice-model-worker.ts` touches the
  network, and it never sees audio.
- Dictation never presses Enter; Return is the keyboard's own key.
- Nothing is decoded before Silero VAD hears speech, and an utterance without speech ends
  empty: Whisper invents words from silence, and its no-speech probability does not flag it.
  No logprob or energy threshold stands in for the VAD.
- The output mode comes from `TERMINAL_MODE_PREDICTION_SAFE` alone; no guessing from text.
- No timers in capture or decoding: utterance end is the committed sample index, partial
  cadence is decode completion, and an abort goes through whisper.cpp's abort callback.
- The worklet, the PCM channel, the decoder, the worker and the controller are on the
  latency-boundary list: no Effect.
- The shim's shortened encoder window is sound only with a model fine-tuned for it (FUTO's
  whisper-acft); a stock Whisper model there repeats itself. Change the model and the window
  together, and measure both with `scripts/run-voice-replay.ts`.
- The models (recogniser and VAD, `VOICE_MODELS`) are pinned by SHA-256 in
  `packages/whisper-wasm/src/model.ts`; the build, the dev server and the browser all verify
  them, and they install as one set behind one marker. They stay out of the repository and
  out of the service worker's caches.
