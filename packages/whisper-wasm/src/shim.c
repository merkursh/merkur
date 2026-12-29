// Merkur's thin C surface over whisper.cpp for the voice worker.
//
// Not whisper.cpp's embind example: this exposes exactly what streaming
// dictation needs and nothing that allocates per call on the JS side.
//
// - The model streams in through a whisper_model_loader whose read callback
//   pulls straight from the worker's OPFS sync access handle into the memory
//   ggml hands it, so loading needs no staging copy of the file.
// - A decode of a recogniser fine-tuned for it (`window: 'utterance'` in
//   model.ts) encodes only the window the utterance needs (audio_ctx, one
//   position per 320 samples, 20 ms) instead of Whisper's fixed 30 s. A stock
//   Whisper decoder over a shortened window loses the end of the speech and
//   repeats itself, so a stock recogniser encodes the full window.
// - Silero VAD, loaded through the same reader, says whether an utterance holds
//   speech at all. Whisper turns silence into words ("you", "So"), and this
//   fine-tuned model's no-speech probability does not flag it, so an utterance
//   with no speech segment is never decoded.
// - The abort callback reads the capture channel's control words through the
//   worker's JS, which is what lets a commit or a cancel stop a partial decode
//   within one graph node. ggml checks it on the calling thread, the voice
//   worker, where that JS lives.

#include <emscripten.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "ggml-backend.h"
#include "whisper.h"

EM_JS(size_t, merkur_js_read, (void *output, size_t size), {
  return Module.merkurReadModel(output, size);
});
EM_JS(int, merkur_js_eof, (), { return Module.merkurModelEof() ? 1 : 0; });
EM_JS(int, merkur_js_should_abort, (), { return Module.merkurShouldAbort() ? 1 : 0; });

// The encoder window the fine-tuned models were built to run with, as their
// authors' own voice input sets it: the speech plus 32 positions (0.64 s), and
// never fewer than 160 (3.2 s). Below that minimum even the fine-tuned model
// repeated itself on a 1.6 s utterance (docs/voice-input.md).
#define MERKUR_AUDIO_CTX_MARGIN 32
#define MERKUR_AUDIO_CTX_MIN 160

static struct whisper_context *g_context = NULL;
static struct whisper_vad_context *g_vad = NULL;
static float *g_pcm = NULL;
static int g_pcm_capacity = 0;
static char *g_text = NULL;
static size_t g_text_capacity = 0;

static size_t loader_read(void *context, void *output, size_t size) {
  (void)context;
  return merkur_js_read(output, size);
}

static bool loader_eof(void *context) {
  (void)context;
  return merkur_js_eof() != 0;
}

static void loader_close(void *context) { (void)context; }

static bool should_abort(void *user_data) {
  (void)user_data;
  return merkur_js_should_abort() != 0;
}

// Whether ggml registered a GPU device: its WebGPU backend registers one only
// for an adapter with shader-f16, and whisper.cpp asked for the GPU without one
// runs on the CPU instead.
static bool has_gpu_device(void) {
  for (size_t index = 0; index < ggml_backend_dev_count(); index++) {
    enum ggml_backend_dev_type type = ggml_backend_dev_type(ggml_backend_dev_get(index));
    if (type == GGML_BACKEND_DEVICE_TYPE_GPU || type == GGML_BACKEND_DEVICE_TYPE_IGPU) return true;
  }
  return false;
}

// Loads the model through the JS reader. Returns 0 on success, -1 when
// whisper.cpp rejects the model, -2 when asked for the GPU and there is none
// (`WHISPER_NO_GPU` in index.ts): a GPU recogniser never runs on the CPU.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_load(int use_gpu, int flash_attn) {
  if (g_context != NULL) {
    whisper_free(g_context);
    g_context = NULL;
  }
  if (use_gpu != 0 && !has_gpu_device()) return -2;
  struct whisper_model_loader loader = {
      .context = NULL,
      .read = loader_read,
      .eof = loader_eof,
      .close = loader_close,
  };
  struct whisper_context_params params = whisper_context_default_params();
  params.use_gpu = use_gpu != 0;
  params.flash_attn = flash_attn != 0;
  g_context = whisper_init_with_params(&loader, params);
  return g_context == NULL ? -1 : 0;
}

// Loads the Silero VAD model through the JS reader. Returns 0 on success.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_load_vad(void) {
  if (g_vad != NULL) {
    whisper_vad_free(g_vad);
    g_vad = NULL;
  }
  struct whisper_model_loader loader = {
      .context = NULL,
      .read = loader_read,
      .eof = loader_eof,
      .close = loader_close,
  };
  struct whisper_vad_context_params params = whisper_vad_default_context_params();
  // A few milliseconds of LSTM over the utterance: one thread, on the caller.
  params.n_threads = 1;
  params.use_gpu = false;
  g_vad = whisper_vad_init_with_params(&loader, params);
  return g_vad == NULL ? -1 : 0;
}

// ── Streaming speech detection ──────────────────────────────────────────────
//
// Silero runs once over each utterance, as audio arrives: its LSTM state is
// carried from chunk to chunk (whisper_vad_detect_speech_no_reset), and each
// chunk's probability steps the segment rules of whisper.cpp's
// whisper_vad_segments_from_probs at whisper_vad_default_params(). Every sample
// is scanned once. Speech is heard at the first prefix of the utterance, in
// whole chunks, in which whisper.cpp would find a speech segment, so the answer
// does not depend on how the audio was split into calls. The rules keep running
// after it, for where the speech stops.

// Silero's chunk at 16 kHz. merkur_whisper_vad_feed checks it against the
// model's own window through the probability count whisper returns.
#define MERKUR_VAD_CHUNK 512

static int g_vad_fed = 0;       // samples fed since the reset
static bool g_vad_in_speech = false;
static int g_vad_run_start = 0; // first sample of the current run
static int g_vad_silence = -1;  // first sample of the silence ending it, -1 while none
static int g_vad_onset = -1;    // first sample of the first segment, -1 until one
static int g_vad_end = -1;      // where the last run ended, -1 inside one and before any

EMSCRIPTEN_KEEPALIVE int merkur_whisper_vad_chunk(void) { return MERKUR_VAD_CHUNK; }

EMSCRIPTEN_KEEPALIVE void merkur_whisper_vad_reset(void) {
  if (g_vad != NULL) whisper_vad_reset_state(g_vad);
  g_vad_fed = 0;
  g_vad_in_speech = false;
  g_vad_run_start = 0;
  g_vad_silence = -1;
  g_vad_onset = -1;
  g_vad_end = -1;
}

// One chunk's probability, the chunk starting at sample `at`. The segment rules
// with no maximum speech duration (the default), and before the padding and
// merging, neither of which changes whether a segment exists: a run closed by
// the minimum silence is a segment when longer than the minimum speech, and so
// is one still open where the prefix ends.
static void vad_step(float probability, int at, const struct whisper_vad_params *params) {
  const int min_speech = WHISPER_SAMPLE_RATE * params->min_speech_duration_ms / 1000;
  const int min_silence = WHISPER_SAMPLE_RATE * params->min_silence_duration_ms / 1000;
  float low = params->threshold - 0.15f;
  if (low < 0.01f) low = 0.01f;
  if (probability >= params->threshold) {
    g_vad_silence = -1;
    if (!g_vad_in_speech) {
      g_vad_in_speech = true;
      g_vad_run_start = at;
      g_vad_end = -1;
      return;
    }
  } else if (g_vad_in_speech && probability < low) {
    if (g_vad_silence < 0) g_vad_silence = at;
    if (at - g_vad_silence >= min_silence) {
      if (g_vad_onset < 0 && g_vad_silence - g_vad_run_start > min_speech) {
        g_vad_onset = g_vad_run_start;
      }
      g_vad_in_speech = false;
      g_vad_end = g_vad_silence;
      g_vad_silence = -1;
      return;
    }
  }
  if (g_vad_onset < 0 && g_vad_in_speech &&
      at + MERKUR_VAD_CHUNK - g_vad_run_start > min_speech) {
    g_vad_onset = g_vad_run_start;
  }
}

// Feeds the first `samples` of the PCM buffer, the utterance's next audio: a
// whole number of chunks, or, with `last`, the end of the utterance, whose
// short tail Silero reads padded with silence. Returns the onset of the first
// speech segment, in samples since the reset; -1 while there is none, and
// below -1 on failure.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_vad_feed(int samples, int last) {
  if (g_vad == NULL || samples < 0) return -2;
  if (samples > 0 && (g_pcm == NULL || samples > g_pcm_capacity)) return -2;
  if (!last && samples % MERKUR_VAD_CHUNK != 0) return -2;
  if (samples == 0) return g_vad_onset;
  if (!whisper_vad_detect_speech_no_reset(g_vad, g_pcm, samples)) return -3;
  const int chunks = (samples + MERKUR_VAD_CHUNK - 1) / MERKUR_VAD_CHUNK;
  if (whisper_vad_n_probs(g_vad) != chunks) return -4;
  const float *probabilities = whisper_vad_probs(g_vad);
  const struct whisper_vad_params params = whisper_vad_default_params();
  for (int index = 0; index < chunks; index += 1) {
    vad_step(probabilities[index], g_vad_fed + index * MERKUR_VAD_CHUNK, &params);
  }
  g_vad_fed += chunks * MERKUR_VAD_CHUNK;
  return g_vad_onset;
}

// Where the run being heard started, -1 outside one: the earliest sample a
// detection still to come can name as its onset.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_vad_run_start(void) {
  return g_vad_in_speech ? g_vad_run_start : -1;
}

// Where the last run ended, once its silence has lasted the minimum; -1 inside a
// run and before the first. Any speech since a pause changes it.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_vad_speech_end(void) { return g_vad_end; }

// The PCM buffer the next decode reads, grown to at least `samples`. NULL when
// `samples` is not positive or the buffer cannot hold it.
EMSCRIPTEN_KEEPALIVE float *merkur_whisper_pcm(int samples) {
  if (samples <= 0 || (size_t)samples > SIZE_MAX / sizeof(float)) return NULL;
  if (samples > g_pcm_capacity) {
    float *grown = (float *)realloc(g_pcm, (size_t)samples * sizeof(float));
    if (grown == NULL) return NULL;
    g_pcm = grown;
    g_pcm_capacity = samples;
  }
  return g_pcm;
}

static int append_text(size_t *length, const char *segment) {
  size_t add = strlen(segment);
  if (add > SIZE_MAX / 2 - 1 - *length) return -1;
  if (*length + add + 1 > g_text_capacity) {
    size_t capacity = (*length + add + 1) * 2;
    char *grown = (char *)realloc(g_text, capacity);
    if (grown == NULL) return -1;
    g_text = grown;
    g_text_capacity = capacity;
  }
  memcpy(g_text + *length, segment, add);
  *length += add;
  g_text[*length] = '\0';
  return 0;
}

// Decodes the first `samples` of the PCM buffer.
//
// `partial` selects the streaming profile: greedy, a single segment, and one
// pass. A final decode uses `beam_size` (1 = greedy). `segmented` keeps
// Whisper's segment timestamps, which is how a window longer than 30 s slides:
// every segment but the last is fixed and the window restarts at its end.
// `shortened` encodes only the utterance's window, for a recogniser fine-tuned
// for it. Returns 0 with the text in merkur_whisper_text(), 1 when aborted,
// negative on failure.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_transcribe(int samples, int threads, int partial,
                                                   int segmented, int beam_size, int shortened,
                                                   const char *prompt) {
  if (g_context == NULL || g_pcm == NULL || samples <= 0 || samples > g_pcm_capacity) return -2;

  enum whisper_sampling_strategy strategy =
      beam_size > 1 ? WHISPER_SAMPLING_BEAM_SEARCH : WHISPER_SAMPLING_GREEDY;
  struct whisper_full_params params = whisper_full_default_params(strategy);
  params.n_threads = threads;
  params.language = "en";
  params.translate = false;
  params.detect_language = false;
  params.no_context = true;
  params.no_timestamps = segmented == 0;
  params.single_segment = partial != 0 && segmented == 0;
  params.print_special = false;
  params.print_progress = false;
  params.print_realtime = false;
  params.print_timestamps = false;
  params.suppress_blank = true;
  params.suppress_nst = true;
  // No temperature fallback: one deterministic pass, whose latency is known.
  params.temperature = 0.0f;
  params.temperature_inc = 0.0f;
  params.greedy.best_of = 1;
  params.beam_search.beam_size = beam_size > 1 ? beam_size : 1;
  params.initial_prompt = (prompt != NULL && prompt[0] != '\0') ? prompt : NULL;
  if (shortened != 0) {
    int window = (samples + 319) / 320 + MERKUR_AUDIO_CTX_MARGIN;
    if (window < MERKUR_AUDIO_CTX_MIN) window = MERKUR_AUDIO_CTX_MIN;
    int limit = whisper_model_n_audio_ctx(g_context);
    params.audio_ctx = window < limit ? window : limit;
  }
  params.abort_callback = should_abort;
  params.abort_callback_user_data = NULL;

  int status = whisper_full(g_context, params, g_pcm, samples);
  if (merkur_js_should_abort() != 0) return 1;
  if (status != 0) return -1;

  size_t length = 0;
  if (append_text(&length, "") != 0) return -3;
  int segments = whisper_full_n_segments(g_context);
  for (int index = 0; index < segments; index += 1) {
    const char *segment = whisper_full_get_segment_text(g_context, index);
    if (segment != NULL && append_text(&length, segment) != 0) return -3;
  }
  return 0;
}

EMSCRIPTEN_KEEPALIVE const char *merkur_whisper_text(void) { return g_text == NULL ? "" : g_text; }

// Segments of the last decode, for sliding a long window.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_segments(void) {
  return g_context == NULL ? 0 : whisper_full_n_segments(g_context);
}

static bool is_segment(int index) {
  return g_context != NULL && index >= 0 && index < whisper_full_n_segments(g_context);
}

// A segment's text; "" for an index the last decode did not produce.
EMSCRIPTEN_KEEPALIVE const char *merkur_whisper_segment_text(int index) {
  if (!is_segment(index)) return "";
  const char *text = whisper_full_get_segment_text(g_context, index);
  return text == NULL ? "" : text;
}

// End of a segment in samples from the start of the decoded window (Whisper's
// timestamps are 10 ms units, 160 samples); -1 for an index the last decode
// did not produce.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_segment_end(int index) {
  if (!is_segment(index)) return -1;
  int64_t end = whisper_full_get_segment_t1(g_context, index);
  if (end < 0) return 0;
  if (end > INT32_MAX / 160) return INT32_MAX;
  return (int)(end * 160);
}

EMSCRIPTEN_KEEPALIVE void merkur_whisper_free(void) {
  if (g_context != NULL) whisper_free(g_context);
  g_context = NULL;
  if (g_vad != NULL) whisper_vad_free(g_vad);
  g_vad = NULL;
  free(g_pcm);
  g_pcm = NULL;
  g_pcm_capacity = 0;
  free(g_text);
  g_text = NULL;
  g_text_capacity = 0;
}
