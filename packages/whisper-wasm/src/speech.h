// The half of the voice worker's C surface that Whisper's module (shim.c) and the
// streaming recogniser's (stream.c) share.
//
// - A model streams in through a read callback that pulls straight from the
//   worker's OPFS sync access handle into the memory ggml hands it, so loading
//   needs no staging copy of the file.
// - Silero VAD says whether an utterance holds speech at all, and where it stops.
//   Whisper turns silence into words ("you", "So"), and its no-speech probability
//   does not flag it, so an utterance with no speech segment is never decoded.
//
// The exports JavaScript calls (`merkur_vad_*`, `merkur_pcm`) are in speech.c.
#ifndef MERKUR_SPEECH_H
#define MERKUR_SPEECH_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "whisper.h"

// Reads the next bytes of the model being loaded.
size_t merkur_model_read(void *context, void *output, size_t size);

// The same reader as whisper.cpp takes it.
struct whisper_model_loader merkur_model_loader(void);

// The PCM buffer when it holds `samples`, NULL when it does not.
const float *merkur_heard_pcm(int samples);

void merkur_speech_free(void);

#endif
