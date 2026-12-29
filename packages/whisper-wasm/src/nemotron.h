// The streaming recogniser (nemotron.cpp): audio in as it arrives, text out as it
// settles. One thread calls it.
#ifndef MERKUR_NEMOTRON_H
#define MERKUR_NEMOTRON_H

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

struct nemotron;

// Reads the next `size` bytes of the model file, returning how many there were.
typedef size_t (*nemotron_read)(void *context, void *output, size_t size);

// Loads the model, whose file is read once from start to end. `chunk` is how many
// 80 ms encoder frames are encoded at a time: 2, 7 or 14, the latencies the model
// was trained for. `threads` is the most a call may ask for. NULL when the file is
// not this model or does not fit.
struct nemotron *nemotron_load(nemotron_read read, void *context, int chunk, int threads);
// The same without the model's file, to time it on a device: it hears audio at the
// model's own cost, and its text means nothing.
struct nemotron *nemotron_rehearsal(int chunk, int threads);
void nemotron_free(struct nemotron *model);

// The samples of one chunk: feeding this many runs the encoder about once.
int nemotron_step(const struct nemotron *model);

// Starts an utterance steered by the space-separated `words` (the screen's), written
// as a sentence or, with `command`, as a shell's line.
void nemotron_reset(struct nemotron *model, const char *words, bool command);

// Hears the utterance's next 16 kHz samples. Returns the chunks it encoded, 0
// when the audio completes none, or -1 on failure.
int nemotron_feed(struct nemotron *model, const float *pcm, int samples, int threads);

// Whether the text already holds everything said up to the utterance's sample
// `end`: finishing there encodes nothing.
bool nemotron_heard(const struct nemotron *model, int end);

// Ends the utterance, whose speech ended by sample `end`: encodes what is missing of
// it, and fixes all the text. Returns as nemotron_feed does.
int nemotron_finish(struct nemotron *model, int end, int threads);

// The utterance's text so far, and the start of it that can no longer change.
const char *nemotron_text(const struct nemotron *model);
const char *nemotron_fixed_text(const struct nemotron *model);

#ifdef __cplusplus
}
#endif

#endif
