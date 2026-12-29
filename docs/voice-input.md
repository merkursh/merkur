# Voice Input

The on-screen keyboard's microphone key turns speech into terminal input. Recognition is
whisper.cpp compiled to WebAssembly, running in a browser worker on the device in front of
the user, on its processor or, for the larger models, its GPU through WebGPU. Audio, partial hypotheses and the screen text used as a prompt never cross the
network; a committed transcript is terminal input, and goes to the daemon in the session as
typed keys would.

## Gesture

One key, `voice`, in the bottom row of the alpha, numbers and symbols layers between space
and Return (`packages/keyboard/src/layouts/terminal-us.ts`): the slot iOS's URL keyboard gives
its period, so the row keeps its native shape and the period lives on the numbers and symbols
third row. It is a hold key (`activation: 'hold'`): it
commits at touch-down, so capture starts before the gesture is classified, and its release is
reported as one of three outcomes (`KeyboardHoldOutcome`, `packages/keyboard/README.md`).

- **Hold to talk.** A press longer than 250 ms (`ROLLOVER_HOLD_MS`, the keyboard's own
  tap boundary) released over the key commits. Sliding off the key and releasing cancels.
  "Over the key" is the key's rect widened by the profile's hysteresis, the same test every
  key uses.
- **Tap to dictate.** A shorter press latches hands-free recording. A panel rises over the
  keyboard with the live transcript, a level meter, Cancel and Insert; the panel ends it, and
  a press on the mic key under it starts nothing.
- **One finger owns it.** The press is the finger that touched the key; a second finger on
  the key neither latches nor ends it. A touch that slides onto the key from another, or is
  overtaken while over it, commits nothing: a hold key commits only at its own touch-down.
- **Return is always the keyboard's own key.** Dictation never presses Enter, and an
  utterance with no speech inserts nothing.

While the user speaks, the running hypothesis is drawn in the dictation's own transcript,
never in the terminal: a program that owns its input line (Claude Code, an editor) neither
moves nor makes room for text that is not input yet, so text drawn at the cursor would cover
what is there. In hands-free dictation the transcript fills the top of the panel and grows
down; during a hold it takes the quick-access row's place, in the row's own box, and shows
its newest line. Agreed words, and all of them once a pause has been decoded, are drawn in `ink`,
the words still free to change in `meta`,
and when the text outgrows its space the newest lines stay (`transcript-layout.ts`). Nothing reaches the PTY
until the user commits; cancel discards it.

Insert puts in at once the text the partials have fixed (Decoding, below), and the rest when
the final decode of the audio after it finishes. Until then the panel, or the card, stays up
with its buttons busy, so a Return pressed after it leaves follows the whole dictation.

The mic key's states (`checking`, `no-model`, `failed`, `loading`, `idle`, `opening`,
`listening`, `transcribing`) are the keyboard root's `data-voice` attribute, and the transcript
and the meter are OffscreenCanvases drawn on the main thread. None of them changes text or
elements while the terminal draws. The panel's arrival and exit are opacity and transform
only.

The meter is a scrolling waveform of the capture's peak level. The worklet keeps the loudest
sample since the meter last read it, and the meter takes it once per frame
(`takeCaptureLevel`), so no peak between frames is lost. Bars advance every 50 ms of time,
not every frame, and slide between bars by sub-pixel amounts, so the meter moves at one speed
on 60 Hz and 120 Hz screens. Heights are on a decibel scale from -54 to -12 dBFS, raised to
the power 1.5: the microphone is unprocessed, so speech at arm's length peaks around -30 to
-12 dBFS and a quiet room near -55, and the curve keeps speech peaks, which sit within 20 dB
of each other, from drawing as a wall of equal bars.

A press before the device has answered whether the models are installed (`checking`) waits
for the answer with the finger down: models found, it records, latching if the tap already
ended; none, it offers the download. After the worker fails (`failed`), a press starts it
again rather than offering a download. The worker starts whenever the keyboard shows, so its
failure opens the explaining sheet only when it ends an utterance; otherwise it is silent until
a press starts the worker again. A microphone that ends mid-utterance (unplugged,
revoked, taken by a call) cancels it and says so; after a commit the rest is already in the
channel and the final arrives.

## Output

A dictation is inserted in at most two pieces, the fixed text at the commit and the rest at
the final; the second starts with the space that joins them. Each piece is sanitised (C0 and
C1 controls stripped, newlines folded to spaces, trimmed) and sent one of two ways, chosen by
`TERMINAL_MODE_PREDICTION_SAFE`, which the daemon grants only inside an authenticated
`OSC 133;B` prompt boundary (`apps/web/src/voice/voice-text.ts`):

| Mode | When | Whisper prompt | Sent as |
| --- | --- | --- | --- |
| Command | A shell's line editor is at the cursor | The visible screen's words as vocabulary, then shell-style examples | A bracketed `PASTE` record per piece |
| Prose | Anything else (Claude Code, an editor, a REPL) | The visible screen's words as vocabulary | A `TEXT` record per piece, latched modifiers ignored |

The vocabulary is each word on the screen once, in the order of its last appearance (a word is
a run of letters and digits with a letter in it; `screenVocabulary`). Every prompt token costs
every partial and the final a decoder step, and a screen repeats itself; once is all the
spelling Whisper needs, and the raw screen also drowns the style examples ("get" for "git").
The style examples are last in the prompt because whisper.cpp keeps a prompt's tail when it
exceeds `n_text_ctx / 2` tokens: screen vocabulary is what gets cut, never the style. The
mode of an utterance is fixed when it opens.

Prose is prompted with the vocabulary alone. What a user dictates to Claude Code or an editor
names what that screen shows (files, identifiers, products), and without the spelling Whisper
writes "Alizia" for Elysia. A bare word list leaves Whisper's own punctuation and casing as they
are; the same words joined by commas make it drop its punctuation. On native whisper.cpp with
small.en, word error rate with Whisper's English normaliser, and the formatting error rate,
which also counts case and punctuation:

| Speech and screen | No prompt | Vocabulary | Vocabulary, comma-joined |
| --- | --- | --- | --- |
| 40 technical requests to an agent (synthesised speech), its session on screen | 7.0% (formatting 12.5%) | 2.5% (12.2%) | 2.8% (20.0%) |
| LibriSpeech's 73 clean utterances, the same unrelated screen | 4.6% | 5.5% | — |

An unrelated screen costs about a point: a rare screen word now and then replaces a common
spoken one ("Elysia's" for "only his").

## Pipeline

```
main thread                    AudioWorklet                    voice worker (+ pthreads)
getUserMedia on press ───────▶ resample to 16 kHz ───────────▶ partial decodes, back to back
                               write PCM channel (SAB)         final decode on commit
transcript canvas ◀───────────────────────────────── partial ─┤
inputController.sendDictation ◀── fixed text at commit, rest ─┘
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
  end sample; there is no tail timer. A stop names its utterance, so a late stop for a
  cancelled one cannot end the next. The decoder publishes the oldest sample it still needs
  (its window's start), and the worklet never writes a ring past it: a decoder a whole ring
  behind the microphone ends the utterance where the ring filled, as a commit there would,
  and the final decodes all of it.
- **Decoding** (`voice-decoder.ts`, `voice-worker.ts`). Event-driven: a partial starts when
  the last one finished and the channel holds undecoded audio, so the cadence is the device's
  own speed. Partials are greedy, keep Whisper's segments and their timestamps, have no
  temperature fallback, and use one thread fewer than the final. Commit or cancel aborts a
  running decode through whisper.cpp's abort callback, which the CPU backend polls between
  graph nodes and whisper.cpp between decoder steps; on the GPU module a step's graph runs
  to its end, so an abort waits for at most one encoder pass or decoder step.
- **Pauses** (`voice-decoder.ts`). Silero keeps listening through the utterance, and says when
  the speech stops (100 ms below its threshold, its default). A partial that started in speech is
  aborted there, and one that starts in the pause has everything said: it is the final's own
  decode, threads and settings, and until speech resumes nothing is decoded again. (Decoding with
  timestamps, as the partials must, costs 0.2 to 0.6 points of word error rate on each set tried.) A commit with no speech since inserts
  that pass's text, at once if it has finished and otherwise when it does; speech since, however
  short, makes the final decode run. A pass started in a pause is not aborted when speech resumes,
  so on a slow device a speaker who pauses often still sees text. No decode reads more than one
  second of a pause (`SPEECH_TAIL_SAMPLES`), so trailing silence is not encoded either.
- **Local agreement** (`voice-decoder.ts`). The words two consecutive partials agree on, from
  the start of the window, are agreed (LocalAgreement-2). The leading segments of a partial
  whose words are all agreed, never its last, become fixed text, and the window restarts
  where the last of them ends: a segment boundary is where whisper.cpp itself starts its next
  window. Each later decode reads only the audio after the cut, prompted with the fixed text
  as Whisper prompts each 30 s window with the last, so a partial costs the phrase being
  spoken. The final decodes only that tail: a commit waits on the last phrase, and inserts the
  fixed text before the tail is decoded. Fixed text only grows and is never decoded again.
  Past 30 s with no agreed segment to cut at, the window slides on the same timestamps:
  every segment but the last is fixed and the window restarts at the end of the last one
  fixed; a window of one segment fixes it and restarts at its end, as whisper.cpp's own seek
  does.
- **Speech gate** (`voice-decoder.ts`, `shim.c`). Nothing is decoded until Silero VAD finds
  a speech segment (probability 0.5 for at least 250 ms, its defaults). Whisper turns silence
  and breath into words ("you", "So"), and the shipped model's no-speech probability is near
  zero for silence and speech alike, so it cannot flag them. An utterance with no speech
  shows no partials and ends with no text. Silero streams over the utterance: each 32 ms chunk
  is read once, its LSTM state carried to the next, and its probability steps whisper.cpp's
  own segment rules, so speech is heard at the first prefix of the utterance in which
  whisper.cpp would find a segment, however the audio arrived. The decode window starts one
  second, `SPEECH_LEAD_SAMPLES`, before the onset, and until speech is heard it trails the
  earliest onset still possible by the same lead, so leading silence is never encoded.
- **Encoder window** (`shim.c`). With Small and Medium, the encoder runs over the utterance
  plus 32 positions (0.64 s), and never fewer than 160 (3.2 s), instead of Whisper's fixed
  30 s: one position is 20 ms, and encoding dominates a decode's cost. This is sound only with
  a model fine-tuned for it (see Models); Large is stock Whisper and encodes the full 30 s
  (`VoiceRecogniser.window`).
- **Lifetime.** The worker exists while the keyboard is visible and the models are
  installed. It is terminated when the keyboard hides or the page is hidden, which frees the
  models' memory before a phone evicts the app. Each compiled module, CPU and GPU, is cached
  per page. Each
  model loads from OPFS through a 4 MiB read-ahead buffer: whisper.cpp's loader issues about
  100,000 small reads, and each read of an OPFS handle is a call into the browser's file
  backend.

## Models

Three sizes, each a recogniser and the shared speech gate, pinned by file name, SHA-256 and size
in `packages/whisper-wasm/src/model.ts` (`VOICE_RECOGNISERS`, `VOICE_VAD_MODEL`); one size is
installed at a time, as one set:

| Size | Recogniser | Download | Runs on | Encoder window |
| --- | --- | --- | --- | --- |
| Small | FUTO's base.en fine-tuned for a shortened window, `q8_0` | 83 MB | CPU, every browser | the utterance |
| Medium | FUTO's small.en fine-tuned for a shortened window, `q8_0` | 265 MB | CPU, every browser | the utterance |
| Large | OpenAI's large-v3-turbo, ggml-org's `q5_0` | 575 MB | GPU, WebGPU with `shader-f16` | 30 s |

The speech gate, `VOICE_VAD_MODEL`, is Silero VAD v6.2.0 (MIT) in ggml-org's conversion for
whisper.cpp, at a pinned revision, under 1 MB. On native whisper.cpp it scored at most 0.09 on
silence and noise and 1.0 on all 73 corpus utterances; replayed through the voice pipeline,
silence, pink noise and rumble end with no text within 30 ms of release, and the speech clips'
transcripts are unchanged.

Small and Medium are English-only, FUTO's base.en and small.en fine-tuned for a shortened
encoder window ([whisper-acft](https://github.com/futo-org/whisper-acft), Apache-2.0, from
OpenAI's Whisper, MIT), in FUTO's whisper.cpp `q8_0` builds, and the encoder window rule is the
one FUTO's own voice input runs them with. Large is multilingual, decoded as English: stock
Whisper (MIT) in ggml-org's quantised conversion at a pinned revision, which repeats itself over
the shortened window (below), so it encodes the full 30 s.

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
agrees with the browser pipeline within 0.3 points on the fine-tuned base.en. Large's model
fails the same way: over the shortened window large-v3-turbo's word error rate passed 290% on
both sets below, with runaway repetitions in 7 of 70 utterances, and medium.en repeated a 5 s
request to its token limit. Over the full window large-v3-turbo did not repeat once.

Medium is the most accurate size FUTO publishes for the shortened window. On native whisper.cpp
at the pinned commit, with Whisper's English normaliser, over LibriSpeech's clean sample set
and 120 utterances of its harder test-other set:

| Recogniser, decoding | Clean | Test-other | Decode time |
| --- | --- | --- | --- |
| base.en fine-tuned, greedy | 7.4% | 10.8% | 1× |
| small.en fine-tuned, greedy | 4.6% | 8.1% | 2.2× |
| small.en fine-tuned, beam of 5 | 4.8% | 8.0% | about 5× |

small.en makes about 40% fewer errors than base.en on both. A beam buys it nothing, so the
final is greedy like the partials. tiny.en is roughly twice as fast as base.en.

The three sizes, on native whisper.cpp at the pinned commit with Whisper's English normaliser:
40 technical requests to an agent (synthesised speech) prompted with their screen's vocabulary,
as prose is, and 30 utterances of LibriSpeech's test-other set, unprompted. Compute is one
final's CPU time on four cores, relative to Small:

| Size | Technical requests (formatting) | Test-other | Compute |
| --- | --- | --- | --- |
| Small | 4.0% (12.7%) | 15.0% | 1× |
| Medium | 2.5% (12.2%) | 10.5% | 2.2× |
| Large | 3.2% (14.3%) | 5.1% | about 90× |

On hard natural speech each size makes about a third to a half fewer errors than the one below
it. On clear speech with the screen's spelling, Medium and Large are within a few words of each
other on this set. On the CPU, Large's finals would take seconds per second of speech, which is
why it runs only on the GPU, where the cost is the device's. ggml's WebGPU kernels at the
pinned commit were checked natively on large-v3-turbo, through Dawn on Mesa's software Vulkan
driver: it transcribed a technical request word for word as its CPU run did.

The web build holds no model, so the end-to-end suites and the NAT lab, which never dictate,
need none. What serves the app installs each beside the build as `/models/<file>`
(`packages/whisper-wasm/src/model-files.ts`), holding it to its SHA-256: the deployment from
Bazel's pinned download (Building, below), and `bun run build:web` from the whisper package's
untracked `models` directory, which `bun run build:wasm` fills and the dev server streams from. CI
fetches the pins through its remote downloader. The server serves `/models/` immutable. The
repository never holds the binaries.

On the device, the first press with no models opens a sheet with the three sizes and what each
downloads. Medium, the most accurate size every browser runs, is chosen until the user picks;
the button names the megabytes, and while the download runs it is the progress bar and stops it.
The download worker (`voice-model-worker.ts`) streams each file of the tier's set (its recogniser
and the speech gate) into OPFS through a sync access handle while hashing it, and writes one
`.verified` marker, named for the tier and the set's digests, only when every length and SHA-256
matches; the marker is what "installed" means, and one tier is installed at a time. A file of
the set already verified (the speech gate, when changing size) is kept, not fetched again.
`navigator.storage.persist()` is requested. The models bypass the service worker and are not in
the shell precache: OPFS is their only cache.

A download that stops continues (`voice-model-download.ts`). When a response ends early, the
worker asks for the rest from the byte it holds, for as long as each response brings something;
one that brings nothing, or a stop, ends the attempt and keeps what arrived. The next attempt, in
this page or a later one, hashes the bytes held and asks for the rest, and the sheet and the row
say how much is here. A set that fails its checksum, or does not fit, is removed. The server
answers a whole request from the model's Brotli twin and a `Range` from the file itself, whose
bytes the range counts.

Keyboard settings' voice model row names the installed size or the part an unfinished download
left, removes either, and offers Small, Medium and Large with each download's size, the row's
line counting the megabytes as they arrive and Remove turned to Stop. Choosing a size downloads
it beside the one installed, which keeps working until the new set is verified and its marker
written; then the old set is removed. Large runs on the GPU module, so it needs a WebGPU adapter
with `shader-f16`, which ggml's WebGPU backend requires; where the browser gives none, Large
stays focusable and unavailable, with the reason, and the download worker refuses it too
(`gpu`). An install asked for while one runs, from the sheet or the row, joins it when it is the
same size (`installVoiceModel`), so a set is fetched once.

An installed model that will not load is replaced from the sheet that says so: it is removed and
the sizes are offered. Where the browser no longer gives Large its GPU, the sheet offers the
sizes and the installed set stays until another is verified.

## On Device, Enforced

| Guarantee | Mechanism |
| --- | --- |
| No platform or remote recognizer | The Web Speech API is never used; neither the server nor the daemon recognises speech. With no model the key offers the download and nothing else. |
| The realms holding audio cannot connect | The voice worker and both whisper modules, CPU and GPU, each of which its pthread workers load, are served with `connect-src 'none'` (`assetContentSecurityPolicies` in `apps/server/src/http/web-ui.ts`; the dev server sends the same `connect-src`). The voice worker's `worker-src` names only the build's two whisper modules, and a pthread's names nothing, so neither can start a realm with a wider policy. WebGPU reaches the device, not the network. The AudioWorklet scope has no network API. |
| The download never sees audio | The model is fetched by its own worker under the document's `connect-src 'self'`, past the HTTP cache (OPFS is its only copy); the voice worker only opens the verified file. Installing, removing and loading each hold the `merkur-voice-models` Web Lock exclusively, so no tab reads a set another is rewriting and no load meets a file another still has open. |
| Nothing about content is reported | No audio, transcript or prompt text reaches telemetry or logs, and none of it reaches the server. A committed transcript reaches the daemon as terminal input, the same `TEXT` or `PASTE` record typing or a paste produces. |
| Microphone scoped to the app | `Permissions-Policy: microphone=(self)`. |

## Building

Bazel compiles whisper.cpp, an `http_archive` of the pinned commit, with the Bazel Central
Registry's Emscripten (`emsdk`) and the flags and sources of whisper.cpp's own CMake build for
ggml's CPU backend: SIMD, pthreads with a pre-spawned pool, LTO, ES module output, linked with
`packages/whisper-wasm/src/shim.c` (`//tools/bazel/wasm/whisper-wasm:pkg`). Two patches change
it. `whisper-logits.patch` has the decoder project onto the vocabulary only the batch rows whose
logits are read: upstream projects every token of a prompt, the decoder's largest matrix once
per prompt token, though a decode reads only the last.

`whisper-simd128.patch` changes three of ggml's WebAssembly kernels. The `q8_0` dot product,
where Small and Medium spend most of a decode, multiplies 8-bit lanes and adds two products in
16 bits, which `q8_0`'s range of -127 to 127 always fits. Upstream widens to 16 bits first and
uses `i32x4.dot_i16x8_s`, which x86 has as one instruction and ARM as three. The quantiser
rounds, as ggml's reference does; upstream's WebAssembly one truncates, which moves half of all
activations by a step and doubles the quantisation error. An F16 load converts four lanes at
once instead of one at a time through a table.

Each module declares the memory its largest model needs as its maximum: 1 GB for the CPU module,
where Medium peaks at 915 MB over 60 s of speech, and 1.5 GB for the GPU module, where Large was
seen at 1,239 MB in WebKit. The maximum alone can stop a worker: on an iPhone 16 Pro (iOS 27.2) the
voice worker is refused a shared memory with a 2 GB maximum, a `RangeError` when it is created and
before any of the model is read, and is given one of 1.5 GB.

The GPU module (`pkg/whisper-wasm-gpu.js`) is the same shim over whisper.cpp with ggml's
WebGPU backend registered beside the CPU one, built as whisper.cpp's CMake build does for
`-DGGML_WEBGPU=ON`: its WGSL shaders embedded as a header (`embed_wgsl.sh`, the same
embedding as upstream's `embed_wgsl.py`), and Dawn's `webgpu.h` for Emscripten (`emdawnwebgpu`,
an `http_archive` of the Dawn release the pinned Emscripten's port names) compiled into it
instead of by the port at link time. ggml's scheduler places each op on the GPU, and the few
the backend lacks on the CPU. WebGPU answers on promises, and a decode waits for them where it
stands through ASYNCIFY, which every browser runs (JSPI is not yet in all of them). Loading and
decoding therefore go through `ccall` with `async` in both modules; in the CPU module it returns
at once, and the CPU module carries none of the rest. Asked for the GPU where ggml registered no WebGPU
device (it registers one only for an adapter with `shader-f16`), the shim refuses the load
(`WHISPER_NO_GPU`) rather than let whisper.cpp run the recogniser on the CPU, and the
keyboard reports `gpu`.

`bun run build:wasm` syncs both into the package's untracked `pkg` directory with the other
WASM packages, and tests and the release read them from Bazel.

The models, each tier's recogniser and the speech gate, are `http_file` pins in
`MODULE.bazel` (`voice_model_small`, `voice_model_medium`, `voice_model_large`,
`voice_vad_model`), which `scripts/toolchain-pins.test.ts` holds equal to
`packages/whisper-wasm/src/model.ts`. `//tools/bazel/wasm:sync` installs them
in the whisper package's untracked `models` directory, and the deployment build reads them from
Bazel directly (`MERKUR_VOICE_MODEL_DIR`, set by `bun_compile`'s `directories`), each beside the
Brotli twin its own action makes (`//tools/bazel/release:voice_model_twins`), which runs again only
when that model moves. The release SBOM describes the
whisper modules by the same pins: whisper.cpp at its archive's commit and SHA-256, Dawn at
its release tag and the package's SHA-256, and the Emscripten release `emsdk` names.

`bun run scripts/run-voice-replay.ts --corpus <dir> --vad-model <ggml-silero.bin> --model
<ggml.bin> [--tier small|medium|large]` replays a directory
of recordings (`<id>.<audio>` beside `<id>.txt`) through the production controller, capture
worklet and voice worker in Chromium, with a MediaStream playing each recording in real time
in place of the microphone, and reports word error rate, model load time, partial cadence and
release-to-text latency. Every candidate recogniser runs behind the same speech gate, as the
tier it would ship as (its module and encoder window), each in its own browser context. Its
latency is the machine it runs on.

Local agreement against decoding the whole utterance at the commit, on the same 73 utterances
and the same machine (Insert to the last piece of text, in ms):

| Decoding | Word error rate | p50 | p95 | Max | Utterances 10 s and over, p50 |
| --- | --- | --- | --- | --- | --- |
| Whole utterance at the commit | 9.04% | 836 | 2713 | 5634 | 2187 |
| Segments fixed by agreement | 9.13% | 837 | 1741 | 3095 | 1444 |
| Words fixed at Silero pauses | 9.57% | 677 | 1795 | 3172 | 1213 |

The error rates differ by about 0.3 points between identical runs. Cutting at Silero's pauses
by Whisper's word timestamps repeats or drops the word at the cut ("sliding along sliding
along"), because those timestamps miss the audio by up to a word; cutting at Whisper's own
segment boundaries does not, and short utterances, which rarely hold two segments, are
decoded whole as before.

What a pause before Insert hides, on twelve technical requests with Medium and a full screen's
vocabulary, on a four-core x86 server (Insert to the last text, in ms), against decoding the
audio again at the commit:

| Pause before Insert | Decoded again, p50 | p95 | The pause's pass, p50 | p95 |
| --- | --- | --- | --- | --- |
| 0.3 s | 4197 | 4864 | 3629 | 4769 |
| 3 s | 4691 | 7914 | 1889 | 2928 |

The vocabulary's share of a decode is large: with Medium on that server, a 4 to 5 s request
decodes in about 2 s unprompted and 3 to 4 s with the 224 tokens a full screen fills. Leaving out
the words Whisper's tokenizer holds whole, on the ground that it can already spell them, halves
the tokens of a prose screen and raises the word error rate on all four pairs of model and screen
tried (Medium, 3.2% to 4.2% and 2.1% to 5.0%), so every word stays.

Command mode's prompt, on 24 spoken commands (synthesised speech; the screen a `git status`,
`ls packages`, `git log` and `kubectl get pods` leave), Insert to the last text in ms:

| Prompt | whisper.cpp | Word error rate | p50 | p95 |
| --- | --- | --- | --- | --- |
| The raw screen | upstream | 25.5% | 1062 | 1648 |
| The raw screen | with `whisper-logits.patch` | 26.6% | 741 | 907 |
| The screen's distinct words | with `whisper-logits.patch` | 12.8% | 720 | 903 |
| The style examples alone | with `whisper-logits.patch` | 34.0% | 387 | 643 |

Twenty-four commands are 94 words, so one word is a point. The patch changes no output; on the
prose set it moved the p50 from 837 to 672 ms, the text already fixed being prose's prompt.
