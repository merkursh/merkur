// What both of the voice worker's modules hold: the reader their models stream in
// through, the PCM buffer, and Silero VAD (speech.h).

#include "speech.h"

#include <emscripten.h>
#include <stdlib.h>

EM_JS(size_t, merkur_js_read, (void *output, size_t size), {
  return Module.merkurReadModel(output, size);
});
EM_JS(int, merkur_js_eof, (), { return Module.merkurModelEof() ? 1 : 0; });

static struct whisper_vad_context *g_vad = NULL;
static float *g_pcm = NULL;
static int g_pcm_capacity = 0;

size_t merkur_model_read(void *context, void *output, size_t size) {
  (void)context;
  return merkur_js_read(output, size);
}

static bool loader_eof(void *context) {
  (void)context;
  return merkur_js_eof() != 0;
}

static void loader_close(void *context) { (void)context; }

struct whisper_model_loader merkur_model_loader(void) {
  return (struct whisper_model_loader){
      .context = NULL,
      .read = merkur_model_read,
      .eof = loader_eof,
      .close = loader_close,
  };
}

const float *merkur_heard_pcm(int samples) {
  return g_pcm != NULL && samples > 0 && samples <= g_pcm_capacity ? g_pcm : NULL;
}

// Loads the Silero VAD model through the JS reader. Returns 0 on success.
EMSCRIPTEN_KEEPALIVE int merkur_vad_load(void) {
  if (g_vad != NULL) {
    whisper_vad_free(g_vad);
    g_vad = NULL;
  }
  struct whisper_model_loader loader = merkur_model_loader();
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

// Silero's chunk at 16 kHz. merkur_vad_feed checks it against the
// model's own window through the probability count whisper returns.
#define MERKUR_VAD_CHUNK 512

static int g_vad_fed = 0;       // samples fed since the reset
static bool g_vad_in_speech = false;
static int g_vad_run_start = 0; // first sample of the current run
static int g_vad_silence = -1;  // first sample of the silence ending it, -1 while none
static int g_vad_onset = -1;    // first sample of the first segment, -1 until one
static int g_vad_end = -1;      // where the last run ended, -1 inside one and before any

EMSCRIPTEN_KEEPALIVE int merkur_vad_chunk(void) { return MERKUR_VAD_CHUNK; }

EMSCRIPTEN_KEEPALIVE void merkur_vad_reset(void) {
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
EMSCRIPTEN_KEEPALIVE int merkur_vad_feed(int samples, int last) {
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
EMSCRIPTEN_KEEPALIVE int merkur_vad_run_start(void) {
  return g_vad_in_speech ? g_vad_run_start : -1;
}

// Where the last run ended, once its silence has lasted the minimum; -1 inside a
// run and before the first. Any speech since a pause changes it.
EMSCRIPTEN_KEEPALIVE int merkur_vad_speech_end(void) { return g_vad_end; }

// The PCM buffer the next decode reads, grown to at least `samples`. NULL when
// `samples` is not positive or the buffer cannot hold it.
EMSCRIPTEN_KEEPALIVE float *merkur_pcm(int samples) {
  if (samples <= 0 || (size_t)samples > SIZE_MAX / sizeof(float)) return NULL;
  if (samples > g_pcm_capacity) {
    float *grown = (float *)realloc(g_pcm, (size_t)samples * sizeof(float));
    if (grown == NULL) return NULL;
    g_pcm = grown;
    g_pcm_capacity = samples;
  }
  return g_pcm;
}

void merkur_speech_free(void) {
  if (g_vad != NULL) whisper_vad_free(g_vad);
  g_vad = NULL;
  free(g_pcm);
  g_pcm = NULL;
  g_pcm_capacity = 0;
}
