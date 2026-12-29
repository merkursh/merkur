// Merkur's thin C surface over whisper.cpp for the voice worker.
//
// Not whisper.cpp's embind example: this exposes exactly what streaming
// dictation needs and nothing that allocates per call on the JS side.
//
// - A decode encodes only the window the utterance needs (audio_ctx, one
//   position per 320 samples, 20 ms) instead of Whisper's fixed 30 s, which is
//   sound because the recognisers it loads are fine-tuned for it (model.ts). A
//   stock Whisper decoder over a shortened window loses the end of the speech and
//   repeats itself.
// - The abort callback reads the capture channel's control words through the
//   worker's JS, which is what lets a commit or a cancel stop a partial decode
//   within one graph node. ggml checks it on the calling thread, the voice
//   worker, where that JS lives.

#include <emscripten.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "speech.h"
#include "whisper.h"

EM_JS(int, merkur_js_should_abort, (), { return Module.merkurShouldAbort() ? 1 : 0; });

// The encoder window the fine-tuned models were built to run with, as their
// authors' own voice input sets it: the speech plus 32 positions (0.64 s), and
// never fewer than 160 (3.2 s). Below that minimum even the fine-tuned model
// repeated itself on a 1.6 s utterance (docs/voice-input.md).
#define MERKUR_AUDIO_CTX_MARGIN 32
#define MERKUR_AUDIO_CTX_MIN 160

static struct whisper_context *g_context = NULL;
static char *g_text = NULL;
static size_t g_text_capacity = 0;

static bool should_abort(void *user_data) {
  (void)user_data;
  return merkur_js_should_abort() != 0;
}

// Loads the model through the JS reader. Returns 0 on success, -1 when
// whisper.cpp rejects it.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_load(void) {
  if (g_context != NULL) {
    whisper_free(g_context);
    g_context = NULL;
  }
  struct whisper_model_loader loader = merkur_model_loader();
  struct whisper_context_params params = whisper_context_default_params();
  params.use_gpu = false;
  params.flash_attn = true;
  g_context = whisper_init_with_params(&loader, params);
  return g_context == NULL ? -1 : 0;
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
// Returns 0 with the text in merkur_whisper_text(), 1 when aborted,
// negative on failure.
EMSCRIPTEN_KEEPALIVE int merkur_whisper_transcribe(int samples, int threads, int partial,
                                                   int segmented, int beam_size,
                                                   const char *prompt) {
  const float *pcm = merkur_heard_pcm(samples);
  if (g_context == NULL || pcm == NULL) return -2;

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

  int status = whisper_full(g_context, params, pcm, samples);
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
  merkur_speech_free();
  free(g_text);
  g_text = NULL;
  g_text_capacity = 0;
}
