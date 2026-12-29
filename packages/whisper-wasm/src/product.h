// The product nearly all of the streaming recogniser's time goes to: an 8-bit
// matrix by a few vectors of floats. It is compiled twice: on WebAssembly's
// relaxed dot product, which an ARM engine compiles to one SDOT, and, for a
// browser without relaxed SIMD, on 16-bit products. The sums are of integers and
// the build fuses no float operations, so both give the same floats.
//
// ggml's kernel takes one row and one vector at a time and pays a table lookup, a
// conversion and a scale for every 32 products. Here eight rows are interleaved,
// so a sum needs no reduction and a vector's values are loaded once for eight
// rows, and a block of weights meets every vector while it is in the first cache.
#ifndef MERKUR_PRODUCT_H
#define MERKUR_PRODUCT_H

#include <wasm_simd128.h>

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <memory>

#include "ggml.h"

namespace merkur {

constexpr int kBlock = 32;  // Q8_0's: 32 values and one half-precision scale
constexpr int kRows = 8;
constexpr int kMostVectors = 14;

// One Q8_0 block, as a GGUF file stores it.
struct StoredBlock {
  ggml_fp16_t scale;
  int8_t values[kBlock];
};
static_assert(sizeof(StoredBlock) == 34);

// How many values of a row lie side by side: what one lane of a product sums.
#ifdef __wasm_relaxed_simd__
constexpr int kRun = 4;
#else
constexpr int kRun = 2;
#endif

// The same block of eight rows: a run of each, then the next run of each.
struct RowsBlock {
  float scales[kRows];
  int8_t values[kRows * kBlock];
};
static_assert(sizeof(RowsBlock) == 288);

// A vector's block, quantised as Q8_0 is. The relaxed dot product takes its signs
// apart: it is the same on every processor only while one side fits seven bits.
struct VectorBlock {
#ifdef __wasm_relaxed_simd__
  int8_t magnitudes[kBlock];
  int8_t signs[kBlock];  // -1 or 0
#else
  int8_t values[kBlock];
#endif
  float scale;
};

// Quantises one vector into every `stride`th block of `to`.
inline void quantise(const float *from, int blocks, VectorBlock *to, int stride) {
  for (int b = 0; b < blocks; b++, from += kBlock, to += stride) {
    v128_t x[8];
    v128_t top = wasm_f32x4_const_splat(0.0f);
    for (int i = 0; i < 8; i++) {
      x[i] = wasm_v128_load(from + 4 * i);
      top = wasm_f32x4_max(top, wasm_f32x4_abs(x[i]));
    }
    top = wasm_f32x4_max(top, wasm_i32x4_shuffle(top, top, 2, 3, 0, 1));
    top = wasm_f32x4_max(top, wasm_i32x4_shuffle(top, top, 1, 0, 3, 2));
    const float high = wasm_f32x4_extract_lane(top, 0);
    to->scale = high / 127.0f;
    const v128_t inverse = wasm_f32x4_splat(high > 0.0f ? 127.0f / high : 0.0f);
    for (int half = 0; half < 2; half++) {
      v128_t n[4];
      for (int i = 0; i < 4; i++) {
        n[i] = wasm_i32x4_trunc_sat_f32x4(
            wasm_f32x4_nearest(wasm_f32x4_mul(x[4 * half + i], inverse)));
      }
      const v128_t bytes = wasm_i8x16_narrow_i16x8(wasm_i16x8_narrow_i32x4(n[0], n[1]),
                                                   wasm_i16x8_narrow_i32x4(n[2], n[3]));
#ifdef __wasm_relaxed_simd__
      wasm_v128_store(to->magnitudes + 16 * half, wasm_i8x16_abs(bytes));
      wasm_v128_store(to->signs + 16 * half, wasm_i8x16_shr(bytes, 7));
#else
      wasm_v128_store(to->values + 16 * half, bytes);
#endif
    }
  }
}

class Matrix {
 public:
  int rows() const { return rows_; }
  int columns() const { return blocks_ * kBlock; }
  int blocks() const { return blocks_; }
  // Rows are computed eight at a time; the last eight are padded with zeros.
  int groups() const { return groups_; }

  // Takes `rows` stored rows of `columns` values.
  void pack(const StoredBlock *stored, int rows, int columns) {
    rows_ = rows;
    blocks_ = columns / kBlock;
    groups_ = (rows + kRows - 1) / kRows;
    packed_ = std::make_unique<RowsBlock[]>(size_t(groups_) * size_t(blocks_));
    for (int row = 0; row < rows; row++) {
      for (int b = 0; b < blocks_; b++, stored++) {
        RowsBlock &block = packed_[size_t(row / kRows) * size_t(blocks_) + size_t(b)];
        const int lane = row % kRows;
        block.scales[lane] = ggml_fp16_to_fp32(stored->scale);
        for (int i = 0; i < kBlock; i += kRun) {
          std::memcpy(block.values + kRows * i + kRun * lane, stored->values + i, kRun);
        }
      }
    }
  }

  // The products of one group's rows with each of `count` vectors, whose blocks
  // are interleaved. Writes kRows floats at `to` for the first vector, and each
  // next vector's `stride` floats on.
  void multiply(int group, const VectorBlock *vectors, int count, float *to, int stride) const {
    const RowsBlock *block = packed_.get() + size_t(group) * size_t(blocks_);
    v128_t low[kMostVectors], high[kMostVectors];
    for (int v = 0; v < count; v++) low[v] = high[v] = wasm_f32x4_const_splat(0.0f);
    for (int b = 0; b < blocks_; b++, block++) {
      const v128_t low_scales = wasm_v128_load(block->scales);
      const v128_t high_scales = wasm_v128_load(block->scales + 4);
      for (int v = 0; v < count; v++, vectors++) {
        v128_t a = wasm_i32x4_const_splat(0), c = a;
        for (int i = 0; i < kBlock; i += 4) add_dots(a, c, block->values + kRows * i, *vectors, i);
        const v128_t scale = wasm_f32x4_splat(vectors->scale);
        low[v] = add_scaled(low[v], a, wasm_f32x4_mul(low_scales, scale));
        high[v] = add_scaled(high[v], c, wasm_f32x4_mul(high_scales, scale));
      }
    }
    for (int v = 0; v < count; v++, to += stride) {
      wasm_v128_store(to, low[v]);
      wasm_v128_store(to + 4, high[v]);
    }
  }

  // `to[0, rows)` += the product of the whole matrix with `from`, on one thread.
  void add_product(const float *from, float *to, VectorBlock *scratch) const {
    quantise(from, blocks_, scratch, 1);
    for (int group = 0; group < groups_; group++) {
      float products[kRows];
      multiply(group, scratch, 1, products, 0);
      const int first = group * kRows, count = std::min(kRows, rows_ - first);
      for (int row = 0; row < count; row++) to[first + row] += products[row];
    }
  }

 private:
  // Adds the dot products of four values of each row, `values`, with the
  // vector's from `i` on: rows 0 to 3 to `low` and 4 to 7 to `high`.
#ifdef __wasm_relaxed_simd__
  static void add_dots(v128_t &low, v128_t &high, const int8_t *values, const VectorBlock &vector,
                       int i) {
    const v128_t sign = wasm_v128_load32_splat(vector.signs + i);
    const v128_t magnitude = wasm_v128_load32_splat(vector.magnitudes + i);
    const auto add = [&](v128_t sum, const int8_t *from) {
      const v128_t negated = wasm_i8x16_sub(wasm_v128_xor(wasm_v128_load(from), sign), sign);
      return wasm_i32x4_relaxed_dot_i8x16_i7x16_add(negated, magnitude, sum);
    };
    low = add(low, values);
    high = add(high, values + 16);
  }
#else
  static void add_dots(v128_t &low, v128_t &high, const int8_t *values, const VectorBlock &vector,
                       int i) {
    const v128_t first = wasm_v128_load(values), second = wasm_v128_load(values + 16);
    const v128_t x = wasm_v128_load16_splat(vector.values + i);
    const v128_t y = wasm_v128_load16_splat(vector.values + i + 2);
    // Two products of 8-bit values, the vector's at most 127, fit 16 bits.
    low = wasm_i32x4_add(low, wasm_i32x4_extadd_pairwise_i16x8(wasm_i16x8_add(
                                  wasm_i16x8_extmul_low_i8x16(first, x),
                                  wasm_i16x8_extmul_low_i8x16(second, y))));
    high = wasm_i32x4_add(high, wasm_i32x4_extadd_pairwise_i16x8(wasm_i16x8_add(
                                    wasm_i16x8_extmul_high_i8x16(first, x),
                                    wasm_i16x8_extmul_high_i8x16(second, y))));
  }
#endif

  static v128_t add_scaled(v128_t total, v128_t sum, v128_t scale) {
    return wasm_f32x4_add(total, wasm_f32x4_mul(wasm_f32x4_convert_i32x4(sum), scale));
  }

  int rows_ = 0, blocks_ = 0, groups_ = 0;
  std::unique_ptr<RowsBlock[]> packed_;
};

}  // namespace merkur

#endif
