# Voice Input

The on-screen keyboard's microphone key turns speech into terminal input. Recognition is
whisper.cpp compiled to WebAssembly, running in a browser worker on the device in front of
the user. Audio, transcripts and the screen text used as a prompt never cross the network.

## Gesture

One key, `voice` in the bottom row of the alpha, numbers and symbols layers
(`packages/keyboard/src/layouts/terminal-us.ts`). It is a hold key (`activation: 'hold'`): it
commits at touch-down, so capture starts before the gesture is classified, and its release is
reported as one of three outcomes (`KeyboardHoldOutcome`, `packages/keyboard/README.md`).

- **Hold to talk.** A press longer than 250 ms (`ROLLOVER_HOLD_MS`, the keyboard's own
  tap boundary) released over the key commits. Sliding off the key and releasing cancels.
  "Over the key" is the key's rect widened by the profile's hysteresis, the same test every
  key uses.
- **Tap to dictate.** A shorter press latches hands-free recording. A panel over the keyboard
  offers Cancel, a level meter, Insert, and Insert ↵. Pressing the mic key again inserts.
- **Return is always a tap.** Speech never presses Enter; Insert ↵ is the one way, and an
  empty transcript inserts nothing and presses nothing.

While the user speaks, the running hypothesis is drawn inline at the cursor as preedit, the
path IME composition uses. Nothing reaches the PTY until the user commits; cancel clears the
preedit.

The mic key's states (`no-model`, `loading`, `idle`, `opening`, `listening`,
`transcribing`) are the keyboard root's `data-voice` attribute, and the meter is an
OffscreenCanvas drawn on the main thread. Neither changes text or elements while the terminal
draws.

## Output

A finished dictation is sanitised (C0 and C1 controls stripped, newlines folded to spaces,
trimmed) and sent one of two ways, chosen by `TERMINAL_MODE_PREDICTION_SAFE`, which the
daemon grants only inside an authenticated `OSC 133;B` prompt boundary
(`apps/web/src/voice/voice-text.ts`):

| Mode | When | Whisper prompt | Sent as |
| --- | --- | --- | --- |
| Command | A shell's line editor is at the cursor | Visible screen text as vocabulary, then shell-style examples | One bracketed `PASTE` record |
| Prose | Anything else (Claude Code, an editor, a REPL) | None | One `TEXT` record, latched modifiers ignored |

The style examples are last in the prompt because whisper.cpp keeps a prompt's tail when it
exceeds `n_text_ctx / 2` tokens: screen vocabulary is what gets cut, never the style. The
mode of an utterance is fixed when it opens and shown on the hands-free panel.

## Pipeline

```
main thread                    AudioWorklet                    voice worker (+ pthreads)
getUserMedia on press ───────▶ resample to 16 kHz ───────────▶ partial decodes, back to back
                               write PCM channel (SAB)         final decode on commit
preedit ◀─────────────────────────────────────────── partial ─┤
inputController.sendDictation ◀───────────────────── final ───┘
```

- **Capture** (`voice-capture-worklet.ts`, `resampler.ts`). A fixed polyphase windowed-sinc
  resampler converts the context rate to 16 kHz. The microphone opens on press and its track
  stops once the utterance's last sample is in the channel, so the OS indicator matches
  intent; the `AudioContext` and worklet stay built and suspended between utterances.
  Microphone processing (echo cancellation, noise suppression, gain control) is off: Whisper
  was trained on unprocessed speech. "Listening" is shown on the first captured quantum.
- **PCM channel** (`pcm-channel.ts`). One SharedArrayBuffer owned by the main thread: a ring
  of 60 s of 16 kHz samples addressed by absolute sample index, plus control words. Neither
  realm owns it, so a press while the model loads loses nothing. The wake protocol is proven
  in the module's header; the reader parks on `Atomics.waitAsync`. Commit writes the exact
  end sample; there is no tail timer.
- **Decoding** (`voice-decoder.ts`, `voice-worker.ts`). Event-driven: a partial starts when
  the last one finished and the channel holds undecoded audio, so the cadence is the device's
  own speed. Partials are greedy, single-segment, without timestamps or temperature fallback,
  and use one thread fewer than the final. Commit or cancel aborts a running decode through
  whisper.cpp's abort callback, polled between graph nodes. Past 30 s the window slides on
  Whisper's segment timestamps; fixed segments stay preedit until commit.
- **Encoder window** (`shim.c`). The encoder runs over the utterance plus 32 positions
  (0.64 s), and never fewer than 160 (3.2 s), instead of Whisper's fixed 30 s: one position is
  20 ms, and encoding dominates a decode's cost. This is sound only with the shipped model,
  which was fine-tuned for it (see Model).
- **Lifetime.** The worker exists while the keyboard is visible and the model is installed.
  It is terminated when the keyboard hides or the page is hidden, which frees the model's
  memory before a phone evicts the app. The compiled module is cached per page. The model
  loads from OPFS through a 4 MiB read-ahead buffer: whisper.cpp's loader issues about
  100,000 small reads, and each read of an OPFS handle is a call into the browser's file
  backend.

## Model

One English-only model, `VOICE_MODEL` in `packages/whisper-wasm/src/model.ts`: file name,
SHA-256 and size. It is FUTO's base.en fine-tuned for a shortened encoder window
([whisper-acft](https://github.com/futo-org/whisper-acft), Apache-2.0, from OpenAI's Whisper,
MIT), in FUTO's whisper.cpp `q8_0` build, and the encoder window rule is the one FUTO's own
voice input runs it with.

Stock Whisper over a shortened window loses the end of the speech and repeats a sentence
until its token limit; decoding with timestamps, whose end-of-audio stop would end the loop,
makes it rarer but does not remove it. Replayed through the voice pipeline on the 73
utterances of LibriSpeech's clean sample set (`scripts/run-voice-replay.ts`, word error rate
after one shared normalisation):

| Model and encoder window | Word error rate | Runaway repetitions |
| --- | --- | --- |
| base.en, full 30 s window | 8.4% | none |
| base.en, utterance + 200 positions, timestamps | 11.3% | several |
| base.en fine-tuned, utterance + 32, at least 160 | 8.4% | none |
| base.en fine-tuned, utterance only | 18.4% | one, a 1.6 s utterance |
| tiny.en fine-tuned, utterance + 32, at least 160 | 9.9% | none |
| small.en fine-tuned, utterance + 32, at least 160 | 5.4% | none |

The full-window and small.en rows ran on native whisper.cpp with the same settings, which
agrees with the browser pipeline within 0.3 points on the fine-tuned base.en.

The size is the lowest error rate whose release-to-text p95 stays within 250 ms on the
target phone; tiny.en is roughly twice as fast as base.en, small.en roughly three times
slower.

The web build fetches the model from upstream once into a local cache
(`MERKUR_VOICE_MODEL_DIR`, else `~/.cache/merkur-voice-models`), verifies it, and emits it as
`/models/<file>`; the dev server streams the same file. The server serves `/models/`
immutable. The repository never holds the binary.

On the device, the first press with no model opens a sheet offering the download. The
download worker (`voice-model-worker.ts`) streams the file into OPFS through a sync access
handle while hashing it, and writes a `.verified` marker only when length and SHA-256 match;
the marker is what "installed" means. `navigator.storage.persist()` is requested. The model
bypasses the service worker and is not in the shell precache: OPFS is its only cache. Keyboard
settings show the model's size and remove it.

## On Device, Enforced

| Guarantee | Mechanism |
| --- | --- |
| No platform or remote recognizer | The Web Speech API is never used; neither the server nor the daemon recognises speech. With no model the key offers the download and nothing else. |
| The realms holding audio cannot connect | The voice worker and the whisper module, which every pthread worker loads, are served with `connect-src 'none'` (`apps/server/src/http/web-ui.ts`). The AudioWorklet scope has no network API. |
| The download never sees audio | The model is fetched by its own worker under the document's `connect-src 'self'`; the voice worker only opens the verified file. |
| Nothing about content is reported | No audio, transcript or prompt text reaches telemetry or logs. |
| Microphone scoped to the app | `Permissions-Policy: microphone=(self)`. |

## Building

`bun run --cwd packages/whisper-wasm build` compiles whisper.cpp at the pinned commit
(`scripts/build-whisper-wasm.ts`) with an activated emsdk: SIMD, pthreads with a
pre-spawned pool, LTO, ES module output, linked with `packages/whisper-wasm/src/shim.c`. Its
output, the package's `pkg` directory, is untracked like the other WASM packages' and is what
the web build imports.

`bun run scripts/run-voice-replay.ts --corpus <dir> --model <ggml.bin>` replays a directory
of recordings (`<id>.<audio>` beside `<id>.txt`) through the production controller, capture
worklet and voice worker in Chromium, with a MediaStream playing each recording in real time
in place of the microphone, and reports word error rate, model load time, partial cadence and
release-to-text latency. Its latency is the machine it runs on.
