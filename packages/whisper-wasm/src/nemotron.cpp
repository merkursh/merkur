// Nemotron speech streaming (a cache-aware FastConformer with an RNN-T decoder)
// on whisper.cpp's ggml: the streaming recogniser of voice input.
//
// - Every sample is encoded once. A chunk of encoder frames attends to itself
//   and to the 70 frames before it, whose keys and values are kept projected,
//   and its convolutions read the frames kept from the chunk before. So the
//   work left when the speech stops is one chunk, however long the utterance.
// - The encoder's graph has one shape. It is built and allocated at load and
//   computed again for each chunk; nothing is allocated per chunk.
// - The decoder is a beam over the transducer's tokens. The screen's words
//   steer it: a token that spells on along one of them earns a bonus per
//   letter, and a word left unfinished gives back all it earned. Whisper paid a
//   decoder step per prompt token for the same thing; here it is a table walk.
// - Words every hypothesis of the beam shares can no longer change, since every
//   later hypothesis extends one of these. That prefix is the fixed text.

#include "nemotron.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <map>
#include <memory>
#include <string>
#include <vector>

#include "ggml-alloc.h"
#include "ggml-backend.h"
#include "ggml-cpu.h"
#include "ggml.h"
#include "gguf.h"
#include "product.h"

namespace {

using merkur::Matrix;
using merkur::StoredBlock;
using merkur::VectorBlock;

constexpr int kLayers = 24;
constexpr int kModel = 1024;
constexpr int kHeads = 8;
constexpr int kHead = kModel / kHeads;
constexpr int kLeft = 70;       // encoder frames of history a chunk attends to
constexpr int kKernel = 9;      // causal depthwise convolution
constexpr int kKept = kKernel - 1;
constexpr int kMels = 128;
constexpr int kFft = 512;
constexpr int kBins = kFft / 2 + 1;
constexpr int kWindow = 400;
constexpr int kHop = 160;
constexpr int kSubsampling = 8;
constexpr int kMelKept = 9;     // mel frames of the chunk before that the subsampling reads
constexpr int kTail = 30;       // mel frames after the speech before its last word is written
constexpr int kDropped = 2;     // the encoder frames those produce again
constexpr int kJoint = 640;
constexpr int kLstm = 640;
constexpr int kVocabulary = 1025;
constexpr int kBlank = kVocabulary - 1;
constexpr int kLayersLstm = 2;
constexpr float kNormEps = 1e-5f;
constexpr double kPi = 3.14159265358979323846;

constexpr int kBeam = 4;
constexpr int kExpansions = 4;  // most tokens one encoder frame may emit
constexpr int kCandidates = 8;  // tokens considered per hypothesis
constexpr float kPrune = 10.0f; // log-probability behind the best that ends a hypothesis
// Per letter spelled along a screen word. Higher finds more of the screen's
// names and starts to bend ordinary speech towards them (docs/voice-input.md).
constexpr float kLetterBonus = 0.6f;

// ── Features ────────────────────────────────────────────────────────────────

// Log-mel frames, one per 10 ms, each centred on its hop: frame t reads the
// samples [160 t - 256, 160 t + 256), silence before the stream.
class Mel {
 public:
  Mel() : window_(kFft, 0.0f) {
    const int pad = (kFft - kWindow) / 2;
    for (int i = 0; i < kWindow; i++) {
      window_[pad + i] = float(0.5 - 0.5 * std::cos(2 * kPi * i / (kWindow - 1)));
    }
    for (int i = 0; i < kFft / 2; i++) {
      cos_[i] = float(std::cos(2 * kPi * i / kFft));
      sin_[i] = float(-std::sin(2 * kPi * i / kFft));
    }
    reset();
  }

  // Takes the model's own filters, each `kBins` weights.
  void take_filters(std::vector<float> bank) {
    bank_ = std::move(bank);
    for (int m = 0; m < kMels; m++) {
      const float *weights = bank_.data() + m * kBins;
      first_[m] = 0;
      last_[m] = kBins;
      while (first_[m] < kBins && weights[first_[m]] == 0.0f) first_[m]++;
      while (last_[m] > first_[m] && weights[last_[m] - 1] == 0.0f) last_[m]--;
    }
  }

  void reset() {
    samples_.assign(kFft / 2, 0.0f);
    previous_ = 0.0f;
  }

  // Appends the frames `count` more samples complete to `out`.
  void feed(const float *pcm, int count, std::vector<float> &out) {
    for (int i = 0; i < count; i++) {
      samples_.push_back(pcm[i] - 0.97f * previous_);
      previous_ = pcm[i];
    }
    size_t at = 0;
    for (; at + kFft <= samples_.size(); at += kHop) frame(samples_.data() + at, out);
    samples_.erase(samples_.begin(), samples_.begin() + long(at));
  }

 private:
  void frame(const float *x, std::vector<float> &out) {
    for (int i = 0, j = 0; i < kFft; i++) {
      re_[j] = x[i] * window_[i];
      im_[j] = 0.0f;
      int bit = kFft >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
    }
    for (int size = 2; size <= kFft; size *= 2) {
      const int half = size / 2;
      const int stride = kFft / size;
      for (int start = 0; start < kFft; start += size) {
        for (int k = 0; k < half; k++) {
          const float wr = cos_[k * stride], wi = sin_[k * stride];
          float &ar = re_[start + k], &ai = im_[start + k];
          float &br = re_[start + k + half], &bi = im_[start + k + half];
          const float tr = br * wr - bi * wi, ti = br * wi + bi * wr;
          br = ar - tr;
          bi = ai - ti;
          ar += tr;
          ai += ti;
        }
      }
    }
    for (int m = 0; m < kMels; m++) {
      const float *weights = bank_.data() + m * kBins;
      float sum = 0.0f;
      for (int b = first_[m]; b < last_[m]; b++) {
        sum += weights[b] * (re_[b] * re_[b] + im_[b] * im_[b]);
      }
      out.push_back(std::log(sum + 5.9604644775390625e-08f));
    }
  }

  std::vector<float> window_, bank_, samples_;
  int first_[kMels] = {}, last_[kMels] = {};
  float cos_[kFft / 2], sin_[kFft / 2], re_[kFft], im_[kFft];
  float previous_ = 0.0f;
};

// ── The screen's words ──────────────────────────────────────────────────────

bool is_upper(char c) { return c >= 'A' && c <= 'Z'; }
bool is_lower(char c) { return c >= 'a' && c <= 'z'; }
bool is_digit(char c) { return c >= '0' && c <= '9'; }
bool is_letter(char c) { return is_upper(c) || is_lower(c) || is_digit(c); }
char to_lower(char c) { return is_upper(c) ? char(c - 'A' + 'a') : c; }

struct Piece {
  bool starts_word = false;
  bool punctuation = false;  // carries something that is neither letter nor space
  std::string letters;       // lowercase
  std::string text;          // as written, a leading space for a word start
};

// Where a hypothesis stands in the words: a node, or -1 outside every word, and
// the bonus the unfinished word has earned.
struct Spelling {
  int node = -1;
  float earned = 0.0f;
};

constexpr size_t kLongestName = 4;  // spoken words one name of the screen may take

class Words {
 public:
  // Words of the space-separated list, matched without case. A word the
  // recogniser writes as one token is common enough to need no help. A space may
  // be spoken where a word changes case ("web transport" for WebTransport).
  // `command` writes a shell's line, not a sentence.
  void build(const char *list, const std::vector<Piece> &pieces, bool command) {
    command_ = command;
    nodes_.assign(1, Node());
    joined_.clear();
    std::map<std::string, bool> common;
    for (const Piece &piece : pieces) {
      if (piece.starts_word) common[piece.letters] = true;
    }
    std::string word;
    for (const char *c = list;; c++) {
      if (*c != '\0' && *c != ' ' && *c != '\n') {
        word.push_back(*c);
        continue;
      }
      add(word, common);
      word.clear();
      if (*c == '\0') return;
    }
  }

  // Follows one token, returning what it adds to the hypothesis's score.
  float step(Spelling &at, const Piece &piece) const {
    float change = 0.0f;
    const bool leaves = piece.starts_word || (piece.punctuation && piece.letters.empty());
    if (at.node >= 0 && leaves) {
      const Node &node = nodes_[size_t(at.node)];
      if (node.ends) {
        at = Spelling();
      } else {
        const int next = piece.starts_word && node.breaks ? walk(at.node, piece.letters) : -1;
        if (next >= 0) return advance(at, next, piece);
        change = -at.earned;
        at = Spelling();
      }
    }
    if (piece.starts_word) {
      const int next = walk(0, piece.letters);
      return next < 0 ? change : change + advance(at, next, piece);
    }
    if (at.node < 0) return change;
    const int next = piece.letters.empty() ? -1 : walk(at.node, piece.letters);
    if (next >= 0) return change + advance(at, next, piece);
    change -= at.earned;
    at = Spelling();
    return change;
  }

  // What the end of the speech takes back from a word it cuts off.
  float unfinished(const Spelling &at) const {
    return at.node >= 0 && !nodes_[size_t(at.node)].ends ? at.earned : 0.0f;
  }

  // Writes a run of words that spells one of the screen's mixed-case names the
  // way the screen does. One word the recogniser wrote in lowercase stays when
  // the screen's is all capitals: "module" is not MODULE. In a command every word
  // is the screen's if the screen has it and lowercase if not, and the sentence's
  // own punctuation goes.
  //
  // `held` last words are read but not written, nor is a name that runs into them.
  std::string write(const std::string &text, size_t held = 0) const {
    std::vector<std::string> words;
    size_t from = 0;
    while (from <= text.size()) {
      size_t to = text.find(' ', from);
      if (to == std::string::npos) to = text.size();
      words.push_back(text.substr(from, to - from));
      from = to + 1;
    }
    std::string out;
    const size_t limit = words.size() - std::min(held, words.size());
    for (size_t i = 0; i < limit;) {
      size_t used = 1;
      std::string written = command_ ? plain(words[i]) : words[i];
      for (size_t count = std::min(kLongestName, words.size() - i); count > 0; count--) {
        std::string key;
        bool whole = true;
        std::string tail;
        for (size_t k = 0; k < count && whole; k++) {
          for (const char c : words[i + k]) {
            if (is_letter(c)) {
              if (!tail.empty()) whole = false;
              key.push_back(to_lower(c));
            } else {
              tail.push_back(c);
            }
          }
        }
        if (!whole) continue;
        const auto found = joined_.find(key);
        if (found == joined_.end()) continue;
        if (command_) {
          written = found->second;
        } else {
          if (count == 1 && all_capitals(found->second) && !is_upper(words[i][0])) continue;
          written = found->second + tail;
        }
        used = count;
        break;
      }
      if (i + used > limit) break;
      if (i > 0) out.push_back(' ');
      out += written;
      i += used;
    }
    return out;
  }

 private:
  struct Node {
    std::vector<std::pair<char, int>> next;
    bool ends = false;
    bool breaks = false;
  };

  // A word of a sentence as a shell takes it.
  static std::string plain(std::string word) {
    while (!word.empty() && std::strchr(".,?!:;", word.back()) != nullptr) word.pop_back();
    std::transform(word.begin(), word.end(), word.begin(), to_lower);
    return word;
  }

  static bool all_capitals(const std::string &word) {
    return std::none_of(word.begin(), word.end(), is_lower);
  }

  void add(const std::string &word, const std::map<std::string, bool> &common) {
    if (word.size() < 2 || !std::all_of(word.begin(), word.end(), is_letter)) return;
    std::string key;
    for (const char c : word) key.push_back(to_lower(c));
    // A sentence starts with a capital, so only one further in is a spelling. In a
    // command any is, and the screen's latest spelling stands.
    const auto from = word.begin() + (command_ ? 0 : 1);
    if (std::any_of(from, word.end(), is_upper)) {
      joined_[key] = word;
    } else if (command_) {
      joined_.erase(key);
    }
    if (common.count(key) != 0) return;
    int node = 0;
    for (size_t i = 0; i < word.size(); i++) {
      if (i > 0 && changes(word, i)) nodes_[size_t(node)].breaks = true;
      int next = walk(node, std::string(1, key[i]));
      if (next < 0) {
        next = int(nodes_.size());
        nodes_[size_t(node)].next.emplace_back(key[i], next);
        nodes_.emplace_back();
      }
      node = next;
    }
    nodes_[size_t(node)].ends = true;
  }

  // Whether a new part of the word starts at `i`: aB, ABc, a1, 1a.
  static bool changes(const std::string &word, size_t i) {
    const char before = word[i - 1], here = word[i];
    if (is_digit(before) != is_digit(here)) return true;
    if (is_lower(before) && is_upper(here)) return true;
    return is_upper(before) && is_upper(here) && i + 1 < word.size() && is_lower(word[i + 1]);
  }

  int walk(int node, const std::string &letters) const {
    for (const char c : letters) {
      int next = -1;
      for (const auto &edge : nodes_[size_t(node)].next) {
        if (edge.first == c) next = edge.second;
      }
      if (next < 0) return -1;
      node = next;
    }
    return node;
  }

  static float advance(Spelling &at, int next, const Piece &piece) {
    const float bonus = kLetterBonus * float(piece.letters.size());
    at.earned = at.node < 0 ? bonus : at.earned + bonus;
    at.node = next;
    return bonus;
  }

  bool command_ = false;
  std::vector<Node> nodes_{Node()};
  std::map<std::string, std::string> joined_;
};

// ── The model ───────────────────────────────────────────────────────────────

// One product of the encoder's graph. Threads take its rows a few groups at a
// time, so a slow core holds the others up by no more than one share.
struct Product {
  const Matrix *matrix = nullptr;
  VectorBlock *const *scratch = nullptr;  // one buffer per thread
  std::atomic<int> next{0};
};

constexpr int kShare = 8;  // groups of rows a thread takes at once

void compute_product(ggml_tensor *to, int thread, int, void *context) {
  Product &product = *static_cast<Product *>(context);
  const Matrix &matrix = *product.matrix;
  const ggml_tensor *from = to->src[0];
  const int vectors = int(to->ne[1]), blocks = matrix.blocks();
  VectorBlock *quantised = product.scratch[thread];
  bool ready = false;
  for (;;) {
    const int first = product.next.fetch_add(kShare, std::memory_order_relaxed);
    if (first >= matrix.groups()) return;
    if (!ready) {
      for (int v = 0; v < vectors; v++) {
        const char *row = static_cast<const char *>(from->data) + size_t(v) * from->nb[1];
        merkur::quantise(reinterpret_cast<const float *>(row), blocks, quantised + v, vectors);
      }
      ready = true;
    }
    const int last = std::min(first + kShare, matrix.groups());
    for (int group = first; group < last; group++) {
      matrix.multiply(group, quantised, vectors,
                      static_cast<float *>(to->data) + group * merkur::kRows, int(to->ne[0]));
    }
  }
}

struct LstmState {
  float hidden[kLayersLstm][kLstm];
  float cell[kLayersLstm][kLstm];
};

// What the joint network reads of a hypothesis's tokens.
struct Prediction {
  LstmState state;
  float joint[kJoint];
};

struct Hypothesis {
  float score = 0.0f;
  std::vector<int> tokens;
  std::shared_ptr<const Prediction> prediction;
  Spelling spelling;
};

struct Reader {
  nemotron_read read;
  void *context;
  uint64_t position = 0;

  bool take(void *output, uint64_t offset, size_t size) {
    if (offset < position) return false;
    char skipped[4096];
    while (position < offset) {
      const size_t step = size_t(std::min<uint64_t>(sizeof skipped, offset - position));
      if (read(context, skipped, step) != step) return false;
      position += step;
    }
    const size_t got = read(context, output, size);
    position += got;
    return got == size;
  }
};

size_t read_gguf(void *context, void *output, uint64_t offset, size_t size) {
  return static_cast<Reader *>(context)->take(output, offset, size) ? size : 0;
}

float sigmoid(float x) { return 1.0f / (1.0f + std::exp(-x)); }

}  // namespace

struct nemotron {
  int chunk = 0;    // encoder frames per chunk
  int threads = 1;  // the most a call may ask for
  bool rehearsal = false;  // blank weights, the first layer's standing for every layer's

  ggml_context *weights = nullptr;
  ggml_backend_t backend = nullptr;
  ggml_backend_buffer_t weight_buffer = nullptr;
  std::map<std::string, ggml_tensor *> tensors;  // the float weights
  std::map<std::string, Matrix> matrices;        // the 8-bit ones
  std::vector<std::unique_ptr<Product>> products;
  std::vector<std::vector<VectorBlock>> scratch;  // one per thread
  std::vector<VectorBlock *> scratch_of;

  // The encoder's graph, its inputs, and what each layer keeps of a chunk.
  ggml_context *graph_context = nullptr;
  ggml_cgraph *graph = nullptr;
  ggml_gallocr_t allocator = nullptr;
  ggml_tensor *mel_input = nullptr, *mask_input = nullptr, *output = nullptr;
  ggml_context *state_context = nullptr;
  ggml_backend_buffer_t state_buffer = nullptr;
  ggml_tensor *positions[kLayers] = {};
  ggml_tensor *kept_keys[kLayers] = {}, *kept_values[kLayers] = {}, *kept_frames[kLayers] = {};
  ggml_tensor *new_keys[kLayers] = {}, *new_values[kLayers] = {}, *new_frames[kLayers] = {};
  int history = 0;  // frames of history that are real
  int encoded = 0;  // chunks of this utterance

  std::vector<float> embedding, lstm_bias[kLayersLstm], joint_pred_bias, joint_out_bias;
  const Matrix *lstm_x[kLayersLstm] = {}, *lstm_h[kLayersLstm] = {};
  const Matrix *joint_pred = nullptr, *joint_out = nullptr;

  std::vector<Piece> pieces;
  Words words;
  Mel mel;
  std::vector<float> frames;  // mel frames not yet encoded, the kept ones first
  std::vector<Hypothesis> beam;
  std::shared_ptr<const Prediction> start;
  std::string text, fixed;

  ~nemotron() {
    if (allocator != nullptr) ggml_gallocr_free(allocator);
    if (graph_context != nullptr) ggml_free(graph_context);
    if (state_buffer != nullptr) ggml_backend_buffer_free(state_buffer);
    if (state_context != nullptr) ggml_free(state_context);
    if (weight_buffer != nullptr) ggml_backend_buffer_free(weight_buffer);
    if (weights != nullptr) ggml_free(weights);
    if (backend != nullptr) ggml_backend_free(backend);
  }

  ggml_tensor *weight(const std::string &name) const { return tensors.at(name); }

  std::string layer_name(int layer) const {
    return "encoder.layers." + std::to_string(rehearsal ? 0 : layer) + ".";
  }

  // ── Loading ──

  bool load(Reader &reader) {
    ggml_context *described = nullptr;
    gguf_init_params params = {/*no_alloc=*/true, /*ctx=*/&described};
    gguf_context *file =
        gguf_init_from_callback(read_gguf, &reader, 0, uint64_t(1) << 31, params);
    if (file == nullptr) return false;
    const bool loaded = matches(file) && read_pieces(file) && read_weights(file, described, reader);
    gguf_free(file);
    ggml_free(described);
    return loaded && take_decoder();
  }

  static bool is_number(const gguf_context *file, const char *key, uint32_t value) {
    const int64_t id = gguf_find_key(file, key);
    if (id < 0) return false;
    const gguf_type type = gguf_get_kv_type(file, id);
    if (type == GGUF_TYPE_UINT32) return gguf_get_val_u32(file, id) == value;
    return type == GGUF_TYPE_INT32 && gguf_get_val_i32(file, id) == int32_t(value);
  }

  // The graph is written for this one architecture.
  static bool matches(const gguf_context *file) {
    return is_number(file, "asr.encoder.n_layers", kLayers) &&
           is_number(file, "asr.encoder.d_model", kModel) &&
           is_number(file, "asr.encoder.n_heads", kHeads) &&
           is_number(file, "asr.encoder.conv_kernel_size", kKernel) &&
           is_number(file, "asr.encoder.train_left_ctx", kLeft) &&
           is_number(file, "asr.preprocessor.features", kMels) &&
           is_number(file, "asr.rnnt.blank_id", kBlank) &&
           is_number(file, "asr.rnnt.pred_hidden", kLstm) &&
           is_number(file, "asr.rnnt.joint_dim", kJoint);
  }

  bool read_pieces(const gguf_context *file) {
    const int64_t id = gguf_find_key(file, "asr.tokenizer.vocab");
    if (id < 0 || gguf_get_arr_n(file, id) < size_t(kBlank)) return false;
    static const std::string kMark = "\xe2\x96\x81";  // the tokenizer's word start
    pieces.assign(size_t(kVocabulary), Piece());
    for (int token = 0; token < kBlank; token++) {
      Piece &piece = pieces[size_t(token)];
      std::string text_of = gguf_get_arr_str(file, id, size_t(token));
      if (text_of.compare(0, kMark.size(), kMark) == 0) {
        piece.starts_word = true;
        piece.text = " ";
        text_of.erase(0, kMark.size());
      }
      piece.text += text_of;
      for (const char c : text_of) {
        if (is_letter(c)) {
          piece.letters.push_back(to_lower(c));
        } else {
          piece.punctuation = true;
        }
      }
    }
    return true;
  }

  // Tables this file computes for itself, or does not need.
  static bool skipped(const std::string &name) { return name == "encoder.pos_enc.pe"; }

  // 8-bit weights are packed for `Matrix` as they load, and the rest become
  // floats.
  bool read_weights(const gguf_context *file, ggml_context *described, Reader &reader) {
    const int64_t count = gguf_get_n_tensors(file);
    ggml_init_params params = {ggml_tensor_overhead() * size_t(count), nullptr, true};
    weights = ggml_init(params);
    backend = ggml_backend_cpu_init();
    if (weights == nullptr || backend == nullptr) return false;
    for (int64_t i = 0; i < count; i++) {
      const char *name = gguf_get_tensor_name(file, i);
      const ggml_tensor *source = ggml_get_tensor(described, name);
      if (source->type == GGML_TYPE_Q8_0 || skipped(name)) continue;
      if (source->type != GGML_TYPE_F16 && source->type != GGML_TYPE_F32) return false;
      tensors[name] = ggml_new_tensor(weights, GGML_TYPE_F32, GGML_MAX_DIMS, source->ne);
    }
    weight_buffer = ggml_backend_alloc_ctx_tensors(weights, backend);
    if (weight_buffer == nullptr) return false;
    const size_t data = gguf_get_data_offset(file);
    std::vector<char> stored;
    for (int64_t i = 0; i < count; i++) {
      const char *name = gguf_get_tensor_name(file, i);
      const ggml_tensor *source = ggml_get_tensor(described, name);
      if (skipped(name)) continue;
      const uint64_t offset = data + gguf_get_tensor_offset(file, i);
      if (source->type == GGML_TYPE_F32) {
        if (!reader.take(tensors[name]->data, offset, ggml_nbytes(source))) return false;
        continue;
      }
      stored.resize(ggml_nbytes(source));
      if (!reader.take(stored.data(), offset, stored.size())) return false;
      if (source->type == GGML_TYPE_F16) {
        ggml_fp16_to_fp32_row(reinterpret_cast<const ggml_fp16_t *>(stored.data()),
                              static_cast<float *>(tensors[name]->data), ggml_nelements(source));
      } else {
        matrices[name].pack(reinterpret_cast<const StoredBlock *>(stored.data()),
                            int(source->ne[1]), int(source->ne[0]));
      }
    }
    return true;
  }

  // Blank weights of the model's shapes, for timing a chunk without its file. One
  // layer's are more than a phone's second cache holds, so 24 passes over them
  // cost what the 24 layers' own do.
  bool blank_weights() {
    struct Shape {
      std::string name;
      int64_t size[4];
    };
    std::vector<Shape> floats = {
        {"preprocessor.fb", {kBins, kMels, 1, 1}},
        {"encoder.pre_encode.out.bias", {kModel, 1, 1, 1}},
        {"decoder.prediction.embed.weight", {kLstm, kVocabulary, 1, 1}},
        {"joint.pred.bias", {kJoint, 1, 1, 1}},
        {"joint.enc.bias", {kJoint, 1, 1, 1}},
        {"joint.joint_net.2.bias", {kVocabulary, 1, 1, 1}},
    };
    std::vector<Shape> eights = {
        {"encoder.pre_encode.out", {4352, kModel}},
        {"joint.pred", {kLstm, kJoint}},
        {"joint.enc", {kModel, kJoint}},
        {"joint.joint_net.2", {kJoint, kVocabulary}},
    };
    for (const char *index : {"0", "2", "3", "5", "6"}) {
      const std::string name = std::string("encoder.pre_encode.conv.") + index;
      const bool mixes = *index == '3' || *index == '6';
      floats.push_back({name + ".weight", {mixes ? 1 : 3, mixes ? 1 : 3, mixes ? 256 : 1, 256}});
      floats.push_back({name + ".bias", {256, 1, 1, 1}});
    }
    const std::string block = layer_name(0);
    for (const char *name : {"norm_feed_forward1", "norm_self_att", "norm_conv",
                             "conv.batch_norm", "norm_feed_forward2", "norm_out"}) {
      floats.push_back({block + name + ".weight", {kModel, 1, 1, 1}});
      floats.push_back({block + name + ".bias", {kModel, 1, 1, 1}});
    }
    floats.push_back({block + "self_attn.pos_bias_u", {kHead, kHeads, 1, 1}});
    floats.push_back({block + "self_attn.pos_bias_v", {kHead, kHeads, 1, 1}});
    floats.push_back({block + "conv.depthwise_conv.weight", {kKernel, 1, kModel, 1}});
    for (const char *name : {"q", "k", "v", "out"}) {
      eights.push_back({block + "self_attn.linear_" + name, {kModel, kModel}});
    }
    for (const char *name : {"feed_forward1", "feed_forward2"}) {
      eights.push_back({block + name + ".linear1", {kModel, 4 * kModel}});
      eights.push_back({block + name + ".linear2", {4 * kModel, kModel}});
    }
    eights.push_back({block + "conv.pointwise_conv1", {kModel, 2 * kModel}});
    eights.push_back({block + "conv.pointwise_conv2", {kModel, kModel}});
    for (int layer = 0; layer < kLayersLstm; layer++) {
      const std::string of = "_l" + std::to_string(layer);
      for (const char *name : {"ih", "hh"}) {
        const std::string gates = std::string("decoder.prediction.dec_rnn.lstm.") + name + of;
        eights.push_back({gates, {kLstm, 4 * kLstm}});
        floats.push_back({gates + ".bias", {4 * kLstm, 1, 1, 1}});
      }
    }

    weights = ggml_init({ggml_tensor_overhead() * floats.size(), nullptr, true});
    backend = ggml_backend_cpu_init();
    if (weights == nullptr || backend == nullptr) return false;
    for (const Shape &shape : floats) {
      tensors[shape.name] = ggml_new_tensor(weights, GGML_TYPE_F32, GGML_MAX_DIMS, shape.size);
    }
    weight_buffer = ggml_backend_alloc_ctx_tensors(weights, backend);
    if (weight_buffer == nullptr) return false;
    ggml_backend_buffer_clear(weight_buffer, 0);
    for (const Shape &shape : eights) {
      const int inputs = int(shape.size[0]), outputs = int(shape.size[1]);
      const std::vector<StoredBlock> stored(size_t(inputs / merkur::kBlock) * size_t(outputs));
      matrices[shape.name + ".weight"].pack(stored.data(), outputs, inputs);
    }
    return take_decoder();
  }

  bool take_floats(const std::string &name, int64_t size, std::vector<float> &out) const {
    const auto found = tensors.find(name);
    if (found == tensors.end() || ggml_nelements(found->second) != size) return false;
    const float *data = static_cast<const float *>(found->second->data);
    out.assign(data, data + size);
    return true;
  }

  const Matrix *take_matrix(const std::string &name, int inputs, int outputs) const {
    const auto found = matrices.find(name);
    if (found == matrices.end()) return nullptr;
    const Matrix &matrix = found->second;
    return matrix.columns() == inputs && matrix.rows() == outputs ? &matrix : nullptr;
  }

  // What runs outside the graph: the filters and the decoder's single vectors.
  bool take_decoder() {
    std::vector<float> filters;
    if (!take_floats("preprocessor.fb", kMels * kBins, filters)) return false;
    mel.take_filters(std::move(filters));
    if (!take_floats("decoder.prediction.embed.weight", kVocabulary * kLstm, embedding)) return false;
    for (int layer = 0; layer < kLayersLstm; layer++) {
      const std::string name = "decoder.prediction.dec_rnn.lstm.";
      const std::string of = "_l" + std::to_string(layer);
      lstm_x[layer] = take_matrix(name + "ih" + of + ".weight", kLstm, 4 * kLstm);
      lstm_h[layer] = take_matrix(name + "hh" + of + ".weight", kLstm, 4 * kLstm);
      std::vector<float> second;
      if (lstm_x[layer] == nullptr || lstm_h[layer] == nullptr ||
          !take_floats(name + "ih" + of + ".bias", 4 * kLstm, lstm_bias[layer]) ||
          !take_floats(name + "hh" + of + ".bias", 4 * kLstm, second)) {
        return false;
      }
      for (int i = 0; i < 4 * kLstm; i++) lstm_bias[layer][size_t(i)] += second[size_t(i)];
    }
    joint_pred = take_matrix("joint.pred.weight", kLstm, kJoint);
    joint_out = take_matrix("joint.joint_net.2.weight", kJoint, kVocabulary);
    return joint_pred != nullptr && joint_out != nullptr &&
           take_floats("joint.pred.bias", kJoint, joint_pred_bias) &&
           take_floats("joint.joint_net.2.bias", kVocabulary, joint_out_bias);
  }

  // ── The encoder ──

  // `x` through an 8-bit weight.
  ggml_tensor *project(ggml_context *c, const std::string &name, ggml_tensor *x) {
    products.push_back(std::make_unique<Product>());
    Product &product = *products.back();
    product.matrix = &matrices.at(name + ".weight");
    product.scratch = scratch_of.data();
    return ggml_custom_4d(c, GGML_TYPE_F32, product.matrix->rows(), x->ne[1], 1, 1, &x, 1,
                          compute_product, GGML_N_TASKS_MAX, &product);
  }

  ggml_tensor *norm(ggml_context *c, ggml_tensor *x, const std::string &name) const {
    x = ggml_norm(c, x, kNormEps);
    return ggml_add(c, ggml_mul(c, x, weight(name + ".weight")), weight(name + ".bias"));
  }

  ggml_tensor *feed_forward(ggml_context *c, ggml_tensor *x, const std::string &block,
                            const char *which) {
    ggml_tensor *y = norm(c, x, block + "norm_" + which);
    y = project(c, block + which + ".linear1", y);
    y = project(c, block + which + ".linear2", ggml_silu(c, y));
    return ggml_add(c, x, ggml_scale(c, y, 0.5f));
  }

  // [model, time] to [head, time, heads], contiguous.
  static ggml_tensor *heads(ggml_context *c, ggml_tensor *x) {
    x = ggml_reshape_3d(c, x, kHead, kHeads, x->ne[1]);
    return ggml_cont(c, ggml_permute(c, x, 0, 2, 1, 3));
  }

  ggml_tensor *attention(ggml_context *c, ggml_tensor *x, const std::string &block, int layer) {
    const int total = kLeft + chunk;
    ggml_tensor *y = norm(c, x, block + "norm_self_att");
    ggml_tensor *q = project(c, block + "self_attn.linear_q", y);
    q = ggml_reshape_3d(c, q, kHead, kHeads, chunk);
    new_keys[layer] = heads(c, project(c, block + "self_attn.linear_k", y));
    new_values[layer] = heads(c, project(c, block + "self_attn.linear_v", y));
    ggml_tensor *k = ggml_concat(c, kept_keys[layer], new_keys[layer], 1);
    ggml_tensor *v = ggml_concat(c, kept_values[layer], new_values[layer], 1);
    ggml_tensor *q_u = ggml_add(c, q, weight(block + "self_attn.pos_bias_u"));
    ggml_tensor *q_v = ggml_add(c, q, weight(block + "self_attn.pos_bias_v"));
    q_u = ggml_cont(c, ggml_permute(c, q_u, 0, 2, 1, 3));
    q_v = ggml_cont(c, ggml_permute(c, q_v, 0, 2, 1, 3));
    ggml_tensor *content = ggml_mul_mat(c, k, q_u);  // [total, chunk, heads]
    // One score per relative position; query i reads the run that starts at
    // chunk - 1 - i, so a stride one short of a row lines its keys up.
    ggml_tensor *relative = ggml_mul_mat(c, positions[layer], q_v);
    const size_t row = relative->nb[1] - relative->nb[0];
    relative = ggml_view_3d(c, relative, total, chunk, kHeads, row, relative->nb[2],
                            size_t(chunk - 1) * relative->nb[0]);
    ggml_tensor *scores = ggml_add(c, content, ggml_cont(c, relative));
    scores = ggml_soft_max_ext(c, scores, mask_input, 1.0f / std::sqrt(float(kHead)), 0.0f);
    ggml_tensor *o = ggml_mul_mat(c, ggml_cont(c, ggml_transpose(c, v)), scores);
    o = ggml_cont_2d(c, ggml_permute(c, o, 0, 2, 1, 3), kModel, chunk);
    return ggml_add(c, x, project(c, block + "self_attn.linear_out", o));
  }

  ggml_tensor *convolution(ggml_context *c, ggml_tensor *x, const std::string &block, int layer) {
    ggml_tensor *y = norm(c, x, block + "norm_conv");
    y = project(c, block + "conv.pointwise_conv1", y);
    ggml_tensor *value = ggml_view_2d(c, y, kModel, chunk, y->nb[1], 0);
    ggml_tensor *gate = ggml_view_2d(c, y, kModel, chunk, y->nb[1], kModel * y->nb[0]);
    y = ggml_mul(c, value, ggml_sigmoid(c, ggml_cont(c, gate)));
    y = ggml_cont(c, ggml_transpose(c, y));  // [chunk, model]
    y = ggml_concat(c, kept_frames[layer], y, 0);
    new_frames[layer] =
        ggml_cont(c, ggml_view_2d(c, y, kKept, kModel, y->nb[1], size_t(chunk) * y->nb[0]));
    y = ggml_reshape_4d(c, y, kKept + chunk, 1, kModel, 1);
    ggml_tensor *kernel =
        ggml_reshape_4d(c, weight(block + "conv.depthwise_conv.weight"), kKernel, 1, 1, kModel);
    y = ggml_conv_2d_dw_direct(c, kernel, y, 1, 1, 0, 0, 1, 1);
    y = ggml_cont(c, ggml_transpose(c, ggml_reshape_2d(c, y, chunk, kModel)));
    y = ggml_silu(c, norm(c, y, block + "conv.batch_norm"));
    return ggml_add(c, x, project(c, block + "conv.pointwise_conv2", y));
  }

  // Three strided convolutions, causal in time: 80 ms of mel to one frame.
  ggml_tensor *subsample(ggml_context *c, ggml_tensor *x) {
    const std::string name = "encoder.pre_encode.conv.";
    const auto bias = [&](ggml_tensor *y, const char *index) {
      return ggml_add(c, y, ggml_reshape_3d(c, weight(name + index + ".bias"), 1, 1, 256));
    };
    x = ggml_pad_ext(c, x, 2, 1, 2, 1, 0, 0, 0, 0);
    x = ggml_conv_2d(c, weight(name + "0.weight"), x, 2, 2, 0, 0, 1, 1);
    x = ggml_relu(c, bias(x, "0"));
    const char *steps[2][2] = {{"2", "3"}, {"5", "6"}};
    for (const auto &step : steps) {
      x = ggml_pad_ext(c, x, 2, 1, 2, 1, 0, 0, 0, 0);
      x = ggml_conv_2d_dw_direct(c, weight(name + step[0] + ".weight"), x, 2, 2, 0, 0, 1, 1);
      x = bias(x, step[0]);
      const int64_t bands = x->ne[0], time = x->ne[1];
      ggml_tensor *mix = ggml_reshape_2d(c, weight(name + step[1] + ".weight"), 256, 256);
      x = ggml_cont(c, ggml_transpose(c, ggml_reshape_2d(c, x, bands * time, 256)));
      x = ggml_cont(c, ggml_transpose(c, ggml_mul_mat(c, mix, x)));
      x = ggml_relu(c, bias(ggml_reshape_3d(c, x, bands, time, 256), step[1]));
    }
    const int64_t bands = x->ne[0], time = x->ne[1];
    x = ggml_cont_2d(c, ggml_permute(c, x, 0, 2, 1, 3), bands * 256, time);
    x = ggml_view_2d(c, x, x->ne[0], chunk, x->nb[1], kDropped * x->nb[1]);
    x = project(c, "encoder.pre_encode.out", x);
    return ggml_add(c, x, weight("encoder.pre_encode.out.bias"));
  }

  // The relative positions never change, so each layer projects them once, into
  // [head, position, heads].
  void project_positions() {
    const int count = kLeft + 2 * chunk - 1;
    for (int i = 0; i < count; i++) {
      const double distance = kLeft + chunk - 1 - i;
      float wave[kModel];
      for (int d = 0; d < kModel; d += 2) {
        const double angle = distance * std::exp(-std::log(10000.0) * d / kModel);
        wave[d] = float(std::sin(angle));
        wave[d + 1] = float(std::cos(angle));
      }
      for (int layer = 0; layer < kLayers; layer++) {
        const std::string name = layer_name(layer) + "self_attn.linear_pos.weight";
        float projected[kModel] = {};
        matrices.at(name).add_product(wave, projected, scratch_of[0]);
        float *to = static_cast<float *>(positions[layer]->data);
        for (int head = 0; head < kHeads; head++) {
          std::memcpy(to + size_t(head * count + i) * kHead, projected + head * kHead,
                      kHead * sizeof(float));
        }
      }
    }
  }

  bool prepare() {
    int widest = 0;
    for (const auto &[name, matrix] : matrices) widest = std::max(widest, matrix.blocks());
    scratch.assign(size_t(threads), std::vector<VectorBlock>(size_t(widest) * size_t(chunk)));
    for (std::vector<VectorBlock> &buffer : scratch) scratch_of.push_back(buffer.data());

    ggml_init_params state = {ggml_tensor_overhead() * (4 * kLayers), nullptr, true};
    state_context = ggml_init(state);
    if (state_context == nullptr) return false;
    for (int layer = 0; layer < kLayers; layer++) {
      const auto make = [&](int64_t a, int64_t b, int64_t d) {
        return ggml_new_tensor_3d(state_context, GGML_TYPE_F32, a, b, d);
      };
      positions[layer] = make(kHead, kLeft + 2 * chunk - 1, kHeads);
      kept_keys[layer] = make(kHead, kLeft, kHeads);
      kept_values[layer] = make(kHead, kLeft, kHeads);
      kept_frames[layer] = make(kKept, kModel, 1);
    }
    state_buffer = ggml_backend_alloc_ctx_tensors(state_context, backend);
    if (state_buffer == nullptr) return false;
    if (!rehearsal) project_positions();

    const size_t nodes = 4096;
    ggml_init_params params = {
        ggml_tensor_overhead() * nodes + ggml_graph_overhead_custom(nodes, false), nullptr, true};
    graph_context = ggml_init(params);
    if (graph_context == nullptr) return false;
    ggml_context *c = graph_context;
    graph = ggml_new_graph_custom(c, nodes, false);
    mel_input = ggml_new_tensor_4d(c, GGML_TYPE_F32, kMels, mel_window(), 1, 1);
    mask_input = ggml_new_tensor_2d(c, GGML_TYPE_F32, kLeft + chunk, chunk);
    ggml_set_input(mel_input);
    ggml_set_input(mask_input);
    ggml_tensor *x = subsample(c, mel_input);
    for (int layer = 0; layer < kLayers; layer++) {
      const std::string block = layer_name(layer);
      x = feed_forward(c, x, block, "feed_forward1");
      x = attention(c, x, block, layer);
      x = convolution(c, x, block, layer);
      x = feed_forward(c, x, block, "feed_forward2");
      x = norm(c, x, block + "norm_out");
      for (ggml_tensor *kept : {new_keys[layer], new_values[layer], new_frames[layer]}) {
        ggml_set_output(kept);
        ggml_build_forward_expand(graph, kept);
      }
    }
    output = ggml_add(c, project(c, "joint.enc", x), weight("joint.enc.bias"));
    ggml_set_output(output);
    ggml_build_forward_expand(graph, output);
    allocator = ggml_gallocr_new(ggml_backend_get_default_buffer_type(backend));
    return allocator != nullptr && ggml_gallocr_alloc_graph(allocator, graph);
  }

  int mel_window() const { return kMelKept + chunk * kSubsampling; }

  // Slides [head, kLeft, heads] on by a chunk.
  void keep(ggml_tensor *kept, const ggml_tensor *added) const {
    const size_t history_size = size_t(kLeft) * kHead, added_size = size_t(chunk) * kHead;
    for (int head = 0; head < kHeads; head++) {
      float *to = static_cast<float *>(kept->data) + size_t(head) * history_size;
      const float *from = static_cast<const float *>(added->data) + size_t(head) * added_size;
      std::memmove(to, to + added_size, (history_size - added_size) * sizeof(float));
      std::memcpy(to + history_size - added_size, from, added_size * sizeof(float));
    }
  }

  // Encodes the first `mel_window()` waiting frames; their joint projections
  // are in `output`.
  bool encode(int count) {
    std::memcpy(mel_input->data, frames.data(), ggml_nbytes(mel_input));
    float *mask = static_cast<float *>(mask_input->data);
    for (int q = 0; q < chunk; q++) {
      for (int k = 0; k < kLeft + chunk; k++) *mask++ = k < kLeft - history ? -INFINITY : 0.0f;
    }
    for (const auto &product : products) product->next.store(0, std::memory_order_relaxed);
    ggml_backend_cpu_set_n_threads(backend, std::min(count, threads));
    if (ggml_backend_graph_compute(backend, graph) != GGML_STATUS_SUCCESS) return false;
    for (int layer = 0; layer < kLayers; layer++) {
      keep(kept_keys[layer], new_keys[layer]);
      keep(kept_values[layer], new_values[layer]);
      std::memcpy(kept_frames[layer]->data, new_frames[layer]->data,
                  ggml_nbytes(new_frames[layer]));
    }
    history = std::min(kLeft, history + chunk);
    encoded++;
    frames.erase(frames.begin(), frames.begin() + chunk * kSubsampling * kMels);
    return true;
  }

  // ── The decoder ──

  // Runs the prediction network over one more token. The blank stands for the
  // start of the text, whose embedding is zero.
  std::shared_ptr<const Prediction> predict(const Prediction *before, int token) const {
    auto after = std::make_shared<Prediction>();
    float input[kLstm] = {};
    if (token != kBlank) {
      std::memcpy(input, embedding.data() + size_t(token) * kLstm, sizeof input);
    }
    for (int layer = 0; layer < kLayersLstm; layer++) {
      float gates[4 * kLstm];
      std::memcpy(gates, lstm_bias[layer].data(), sizeof gates);
      lstm_x[layer]->add_product(input, gates, scratch_of[0]);
      if (before != nullptr) {
        lstm_h[layer]->add_product(before->state.hidden[layer], gates, scratch_of[0]);
      }
      float *hidden = after->state.hidden[layer], *cell = after->state.cell[layer];
      for (int i = 0; i < kLstm; i++) {  // input, forget, cell, output
        const float kept = before == nullptr ? 0.0f : before->state.cell[layer][i];
        cell[i] = sigmoid(gates[kLstm + i]) * kept + sigmoid(gates[i]) * std::tanh(gates[2 * kLstm + i]);
        hidden[i] = sigmoid(gates[3 * kLstm + i]) * std::tanh(cell[i]);
      }
      std::memcpy(input, hidden, sizeof input);
    }
    std::memcpy(after->joint, joint_pred_bias.data(), sizeof after->joint);
    joint_pred->add_product(input, after->joint, scratch_of[0]);
    return after;
  }

  // Log-probabilities of every token after `prediction` at an encoder frame.
  void join(const float *frame, const Prediction &prediction, float *scores) const {
    float mixed[kJoint];
    for (int i = 0; i < kJoint; i++) mixed[i] = std::max(0.0f, frame[i] + prediction.joint[i]);
    std::memcpy(scores, joint_out_bias.data(), kVocabulary * sizeof(float));
    joint_out->add_product(mixed, scores, scratch_of[0]);
    const float top = *std::max_element(scores, scores + kVocabulary);
    float sum = 0.0f;
    for (int i = 0; i < kVocabulary; i++) sum += std::exp(scores[i] - top);
    const float total = top + std::log(sum);
    for (int i = 0; i < kVocabulary; i++) scores[i] -= total;
  }

  static bool better(const Hypothesis &a, const Hypothesis &b) { return a.score > b.score; }

  // Moves the beam over one encoder frame: each hypothesis ends the frame with a
  // blank, or emits a token and stays on it.
  void advance(const float *frame) {
    struct Candidate {
      float score;
      size_t from;
      int token;
      Spelling spelling;
    };
    std::vector<Hypothesis> open = std::move(beam), ended;
    float scores[kVocabulary];
    int order[kBlank];
    for (int step = 0; step < kExpansions && !open.empty(); step++) {
      std::vector<Candidate> candidates;
      for (size_t from = 0; from < open.size(); from++) {
        const Hypothesis &hypothesis = open[from];
        join(frame, *hypothesis.prediction, scores);
        const float score = hypothesis.score + scores[kBlank];
        const auto same = std::find_if(ended.begin(), ended.end(), [&](const Hypothesis &other) {
          return other.tokens == hypothesis.tokens;
        });
        if (same == ended.end()) {
          ended.push_back(hypothesis);
          ended.back().score = score;
        } else {
          const float high = std::max(same->score, score), low = std::min(same->score, score);
          same->score = high + std::log1p(std::exp(low - high));
        }
        for (int i = 0; i < kBlank; i++) order[i] = i;
        std::nth_element(order, order + kCandidates, order + kBlank,
                         [&](int a, int b) { return scores[a] > scores[b]; });
        for (int i = 0; i < kCandidates; i++) {
          Spelling spelling = hypothesis.spelling;
          const float bonus = words.step(spelling, pieces[size_t(order[i])]);
          candidates.push_back(
              {hypothesis.score + scores[order[i]] + bonus, from, order[i], spelling});
        }
      }
      std::sort(candidates.begin(), candidates.end(),
                [](const Candidate &a, const Candidate &b) { return a.score > b.score; });
      std::sort(ended.begin(), ended.end(), better);
      float floor = ended.front().score - kPrune;
      if (ended.size() >= size_t(kBeam)) floor = std::max(floor, ended[kBeam - 1].score);
      std::vector<Hypothesis> next;
      for (const Candidate &candidate : candidates) {
        if (next.size() == size_t(kBeam) || candidate.score <= floor) break;
        const Hypothesis &from = open[candidate.from];
        Hypothesis hypothesis;
        hypothesis.score = candidate.score;
        hypothesis.tokens = from.tokens;
        hypothesis.tokens.push_back(candidate.token);
        hypothesis.prediction = predict(from.prediction.get(), candidate.token);
        hypothesis.spelling = candidate.spelling;
        next.push_back(std::move(hypothesis));
      }
      open = std::move(next);
    }
    std::sort(ended.begin(), ended.end(), better);
    if (ended.size() > size_t(kBeam)) ended.resize(kBeam);
    beam = std::move(ended);
  }

  std::string spell(const std::vector<int> &tokens, size_t count) const {
    std::string out;
    for (size_t i = 0; i < count; i++) out += pieces[size_t(tokens[i])].text;
    if (!out.empty() && out[0] == ' ') out.erase(0, 1);
    return out;
  }

  // The best text so far, and the whole words of it nothing can change.
  void publish(bool ended) {
    const Hypothesis *best = &beam.front();
    float top = -INFINITY;
    for (const Hypothesis &hypothesis : beam) {
      const float score = hypothesis.score - words.unfinished(hypothesis.spelling);
      if (score > top) {
        top = score;
        best = &hypothesis;
      }
    }
    text = words.write(spell(best->tokens, best->tokens.size()));
    if (ended) {
      fixed = text;
      return;
    }
    size_t shared = best->tokens.size();
    for (const Hypothesis &hypothesis : beam) {
      size_t same = 0;
      while (same < shared && same < hypothesis.tokens.size() &&
             hypothesis.tokens[same] == best->tokens[same]) {
        same++;
      }
      shared = same;
    }
    // The last shared word may still grow, and a name may start in any of the ones
    // before it that it could reach. Past those, what is written stays.
    const std::string settled = words.write(spell(best->tokens, shared), kLongestName);
    if (settled.size() > fixed.size() && settled.compare(0, fixed.size(), fixed) == 0) {
      fixed = settled;
    }
  }

  // Chunks still to encode before speech that ended at sample `end` has all been
  // written: the recogniser writes a word a little after hearing it.
  int missing(int end) const {
    const int stride = chunk * kSubsampling;
    const int needed = end / kHop + kFft / kHop + kTail - kMelKept - encoded * stride;
    return std::max(0, (needed + stride - 1) / stride);
  }

  void reset(const char *list, bool command) {
    words.build(list, pieces, command);
    mel.reset();
    frames.clear();
    history = 0;
    encoded = 0;
    for (int layer = 0; layer < kLayers; layer++) {
      for (ggml_tensor *kept : {kept_keys[layer], kept_values[layer], kept_frames[layer]}) {
        std::memset(kept->data, 0, ggml_nbytes(kept));
      }
    }
    if (start == nullptr) start = predict(nullptr, kBlank);
    Hypothesis empty;
    empty.prediction = start;
    beam.assign(1, empty);
    text.clear();
    fixed.clear();
  }

  int decode(int count) {
    int chunks = 0;
    while (frames.size() >= size_t(mel_window()) * kMels) {
      if (!encode(count)) return -1;
      const float *encoded = static_cast<const float *>(output->data);
      for (int t = 0; t < chunk; t++) advance(encoded + t * kJoint);
      chunks++;
    }
    return chunks;
  }
};

nemotron *nemotron_load(nemotron_read read, void *context, int chunk, int threads) {
  if (chunk != 2 && chunk != 7 && chunk != 14) return nullptr;  // the model's own latencies
  auto model = std::make_unique<nemotron>();
  model->chunk = chunk;
  model->threads = threads;
  Reader reader = {read, context};
  if (!model->load(reader) || !model->prepare()) return nullptr;
  model->reset("", false);
  return model.release();
}

nemotron *nemotron_rehearsal(int chunk, int threads) {
  auto model = std::make_unique<nemotron>();
  model->chunk = chunk;
  model->threads = threads;
  model->rehearsal = true;
  model->pieces.assign(size_t(kVocabulary), Piece());
  if (!model->blank_weights() || !model->prepare()) return nullptr;
  model->reset("", false);
  return model.release();
}

void nemotron_free(nemotron *model) { delete model; }

int nemotron_step(const nemotron *model) { return model->chunk * kSubsampling * kHop; }

void nemotron_reset(nemotron *model, const char *words, bool command) {
  model->reset(words, command);
}

int nemotron_feed(nemotron *model, const float *pcm, int samples, int threads) {
  model->mel.feed(pcm, samples, model->frames);
  const int chunks = model->decode(threads);
  if (chunks > 0) model->publish(false);
  return chunks;
}

bool nemotron_heard(const nemotron *model, int samples) { return model->missing(samples) == 0; }

int nemotron_finish(nemotron *model, int samples, int threads) {
  const int chunks = model->missing(samples);
  if (chunks > 0) {
    const int needed = kMelKept + chunks * model->chunk * kSubsampling;
    const int waiting = int(model->frames.size()) / kMels;
    // The filters hold back less than a frame, so each hop completes one.
    const std::vector<float> silence(size_t(std::max(0, needed - waiting)) * kHop, 0.0f);
    model->mel.feed(silence.data(), int(silence.size()), model->frames);
    if (model->decode(threads) < 0) return -1;
  }
  model->publish(true);
  return chunks;
}

const char *nemotron_text(const nemotron *model) { return model->text.c_str(); }

const char *nemotron_fixed_text(const nemotron *model) { return model->fixed.c_str(); }
