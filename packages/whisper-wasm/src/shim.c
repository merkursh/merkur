// Merkur's thin C surface over whisper.cpp for the voice worker.
//
// Not whisper.cpp's embind example: this exposes exactly what streaming
// dictation needs and nothing that allocates per call on the JS side.
//
// - The model streams in through a whisper_model_loader whose read callback
//   pulls straight from the worker's OPFS sync access handle into the memory
//   ggml hands it, so loading needs no staging copy of the file.
// - Every decode takes the exact utterance length and encodes only the window
//   it needs (audio_ctx, one position per 320 samples, 20 ms) instead of
//   Whisper's fixed 30 s. That is sound only with a model fine-tuned for it
//   (VOICE_MODEL): a stock Whisper decoder over a shortened window loses the
//   end of the speech and repeats itself.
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
#include <stdlib.h>
#include <string.h>

#include "whisper.h"

EM_JS(size_t, merkur_js_read, (void *output, size_t size), {
  return Module.merkurReadModel(output, size);
});
EM_JS(int, merkur_js_eof, (), { return Module.merkurModelEof() ? 1 : 0; });
EM_JS(int, merkur_js_should_abort, (), { return Module.merkurShouldAbort() ? 1 : 0; });

// The encoder window the fine-tuned model was built to run with, as its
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

// Loads the model through the JS reader. Returns 0 on success.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_load(int use_gpu, int flash_attn) {
  if (g_context != NULL) {
    whisper_free(g_context);
    g_context = NULL;
  }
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

// Whether the first `samples` of the PCM buffer hold speech: at least one
// speech segment at Silero's own defaults (probability 0.5, 250 ms). Returns
// 1 or 0, negative on failure.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_has_speech(int samples) {
  if (g_vad == NULL || g_pcm == NULL || samples <= 0 || samples > g_pcm_capacity) return -2;
  struct whisper_vad_segments *segments =
      whisper_vad_segments_from_samples(g_vad, whisper_vad_default_params(), g_pcm, samples);
  if (segments == NULL) return -1;
  int count = whisper_vad_segments_n_segments(segments);
  whisper_vad_free_segments(segments);
  return count > 0 ? 1 : 0;
}

// The PCM buffer the next decode reads, grown to at least `samples`.
EMSCRIPTEN_KEEPALIVE float *merkur_whisper_pcm(int samples) {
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
// Returns 0 with the text in merkur_whisper_text(), 1 when aborted, negative
// on failure.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_transcribe(int samples, int threads, int partial,
                                                   int segmented, int beam_size,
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
  int window = (samples + 319) / 320 + MERKUR_AUDIO_CTX_MARGIN;
  if (window < MERKUR_AUDIO_CTX_MIN) window = MERKUR_AUDIO_CTX_MIN;
  int limit = whisper_model_n_audio_ctx(g_context);
  params.audio_ctx = window < limit ? window : limit;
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

EMSCRIPTEN_KEEPALIVE const char *merkur_whisper_segment_text(int index) {
  return whisper_full_get_segment_text(g_context, index);
}

// End of a segment in samples (Whisper's timestamps are 10 ms units).
EMSCRIPTEN_KEEPALIVE int merkur_whisper_segment_end(int index) {
  return (int)whisper_full_get_segment_t1(g_context, index) * 160;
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
