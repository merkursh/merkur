// Merkur's thin C surface over the streaming recogniser (nemotron.cpp) for the
// voice worker, beside the reader, PCM buffer and speech gate of speech.c.

#include <emscripten.h>

#include "nemotron.h"
#include "speech.h"

// Encoder frames of 80 ms encoded at a time: 560 ms. The model is as accurate at
// twice that and its text would come half as often (docs/voice-input.md).
#define MERKUR_STREAM_CHUNK 7

static struct nemotron *g_stream = NULL;

// Loads the model through the JS reader; `threads` is the most a call may ask
// for. Returns 0 on success, -1 when the file is not the model or does not fit.
EMSCRIPTEN_KEEPALIVE int merkur_stream_load(int threads) {
  nemotron_free(g_stream);
  g_stream = nemotron_load(merkur_model_read, NULL, MERKUR_STREAM_CHUNK, threads);
  return g_stream == NULL ? -1 : 0;
}

// Stands in for the model without its file, to time a chunk on this device.
// Returns as `merkur_stream_load` does.
EMSCRIPTEN_KEEPALIVE int merkur_stream_rehearse(int threads) {
  nemotron_free(g_stream);
  g_stream = nemotron_rehearsal(MERKUR_STREAM_CHUNK, threads);
  return g_stream == NULL ? -1 : 0;
}

EMSCRIPTEN_KEEPALIVE int merkur_stream_step(void) {
  return g_stream == NULL ? -1 : nemotron_step(g_stream);
}

EMSCRIPTEN_KEEPALIVE void merkur_stream_reset(const char *words, int command) {
  if (g_stream != NULL) nemotron_reset(g_stream, words, command != 0);
}

// Hears the first `samples` of the PCM buffer, the utterance's next audio.
// Returns the chunks it encoded, or below 0 on failure.
EMSCRIPTEN_KEEPALIVE int merkur_stream_feed(int samples, int threads) {
  const float *pcm = merkur_heard_pcm(samples);
  if (g_stream == NULL || pcm == NULL) return -2;
  return nemotron_feed(g_stream, pcm, samples, threads);
}

EMSCRIPTEN_KEEPALIVE int merkur_stream_heard(int end) {
  return g_stream != NULL && nemotron_heard(g_stream, end) ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE int merkur_stream_finish(int end, int threads) {
  return g_stream == NULL ? -2 : nemotron_finish(g_stream, end, threads);
}

EMSCRIPTEN_KEEPALIVE const char *merkur_stream_text(void) {
  return g_stream == NULL ? "" : nemotron_text(g_stream);
}

EMSCRIPTEN_KEEPALIVE const char *merkur_stream_fixed_text(void) {
  return g_stream == NULL ? "" : nemotron_fixed_text(g_stream);
}

EMSCRIPTEN_KEEPALIVE void merkur_stream_free(void) {
  nemotron_free(g_stream);
  g_stream = NULL;
  merkur_speech_free();
}
