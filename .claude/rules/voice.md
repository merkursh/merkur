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
- The voice worker and both whisper modules (CPU `whisper-wasm`, WebGPU `whisper-wasm-gpu`)
  are served with `connect-src 'none'` (`VOICE_REALM_ASSET_PATTERN` in
  `apps/server/src/http/web-ui.ts`). A renamed entry or a
  new realm that holds audio must match it; only `voice-model-worker.ts` touches the
  network, and it never sees audio.
- Dictation never presses Enter; Return is the keyboard's own key.
- Nothing is decoded before Silero VAD hears speech, and an utterance without speech ends
  empty: Whisper invents words from silence, and its no-speech probability does not flag it.
  No logprob or energy threshold stands in for the VAD.
- The output mode comes from `TERMINAL_MODE_PREDICTION_SAFE` alone; no guessing from text.
- Text is fixed only by local agreement (LocalAgreement-2) on Whisper's own segment
  boundaries: a segment, not the last of its pass, whose words two consecutive partials agree
  on. Fixed text only grows; the commit inserts it at once and the final decodes only the
  audio after it. A pass that started in a pause is the final while Silero hears no speech
  after it; only Silero's segment rules say so, never a timer. Re-measure word error rate with `scripts/run-voice-replay.ts` before
  changing the agreement or the cut.
- Every prompt token costs every partial and the final a decoder step: both modes'
  vocabulary is the screen's distinct words (`screenVocabulary`), never its raw text, and
  prose's is a bare list (a punctuated one strips Whisper's punctuation). Keep
  `whisper-logits.patch` across a whisper.cpp bump, or measure its replacement with
  `scripts/run-voice-replay.ts --mode command`.
- `whisper-simd128.patch` is written for ARM: on x86 its dot product is no faster than
  upstream's, so judge a change to it, or dropping it at a whisper.cpp bump, on a phone.
- The live transcript is drawn on an OffscreenCanvas in the dictation's own panel or strip,
  never as terminal preedit and never as DOM text over the terminal.
- No timers in capture or decoding: utterance end is the committed sample index, partial
  cadence is decode completion, and an abort goes through whisper.cpp's abort callback.
- The worklet, the PCM channel, the decoder, the worker and the controller are on the
  latency-boundary list: no Effect.
- The shim's shortened encoder window is sound only with a model fine-tuned for it (FUTO's
  whisper-acft); a stock Whisper model there repeats itself. Each tier's recogniser names its
  window and backend (`VOICE_RECOGNISERS`); change a model and its window together, and
  measure both with `scripts/run-voice-replay.ts --tier`.
- Three tiers, Small and Medium (CPU) and Large (WebGPU, `shader-f16` required); one tier is
  installed at a time. The GPU tier never falls back to the CPU module: where the adapter is
  missing it is unavailable, with the reason.
- The models (each tier's recogniser and the VAD, `VOICE_MODELS`) are pinned by SHA-256 in
  `packages/whisper-wasm/src/model.ts` and `MODULE.bazel`; the build, the dev server and the
  browser all verify them, and a tier installs as one set behind one marker. They stay out
  of the repository and out of the service worker's caches.
