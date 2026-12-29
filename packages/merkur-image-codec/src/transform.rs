//! The integer inverse transform, and adding what it yields to a prediction.
//!
//! Every product is of two 16-bit numbers, which every SIMD baseline multiplies eight at
//! a time. A sound object's values fit with room to spare; a damaged one's are clamped.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    reason = "values are clamped to the type first, and the shift is a small constant"
)]

use crate::predict::{Samples, stride};
use crate::state::State;
use crate::tables::{Basis, Coefficients, STEP_ONE, Side, Transform};

/// Fraction bits of a coefficient, of a half-transformed one, and of a basis function.
const COEFFICIENT_BITS: i32 = 2;
const HALF_BITS: i32 = 4;
const BASIS_BITS: i32 = 10;
const FIRST_SHIFT: i32 = COEFFICIENT_BITS + BASIS_BITS - HALF_BITS;
const SECOND_SHIFT: i32 = HALF_BITS + BASIS_BITS;

// The largest coefficient, a 32x32 block's level, still fits.
const _: () = assert!((255 * 32) << COEFFICIENT_BITS <= i16::MAX as i32);

#[inline(always)]
fn clamp(value: i32) -> i16 {
    value.clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16
}

#[inline(always)]
fn add<const L: usize>(sum: &mut [i32; L], weight: i16, row: &[i16]) {
    let row: &[i16; L] = row.first_chunk().expect("L is at most N");
    for i in 0..L {
        sum[i] += i32::from(weight) * i32::from(row[i]);
    }
}

/// Transforms the first `L` columns of `rows` rows. Cosine functions are even or odd
/// about the middle, so half the sums give the other half.
#[inline(always)]
fn columns<const N: usize, const L: usize>(
    basis: &[[i16; N]; N],
    cosine: bool,
    from: &Samples<N>,
    rows: usize,
    to: &mut Samples<N>,
) {
    const ROUND: i32 = 1 << (FIRST_SHIFT - 1);
    if cosine {
        for y in 0..N / 2 {
            let (mut even, mut odd) = ([ROUND; L], [0; L]);
            for k in (0..rows).step_by(2) {
                add(&mut even, basis[k][y], &from[k]);
            }
            for k in (1..rows).step_by(2) {
                add(&mut odd, basis[k][y], &from[k]);
            }
            for i in 0..L {
                to[y][i] = clamp((even[i] + odd[i]) >> FIRST_SHIFT);
                to[N - 1 - y][i] = clamp((even[i] - odd[i]) >> FIRST_SHIFT);
            }
        }
    } else {
        for y in 0..N {
            let mut sum = [ROUND; L];
            for k in 0..rows {
                add(&mut sum, basis[k][y], &from[k]);
            }
            for i in 0..L {
                to[y][i] = clamp(sum[i] >> FIRST_SHIFT);
            }
        }
    }
}

/// Shows a prediction plus the first `count` coded coefficients in a plane.
#[inline(never)]
pub fn rebuild<const N: usize>(
    state: &mut State,
    plane: usize,
    x: usize,
    y: usize,
    prediction: &Samples<N>,
    levels: &[i16],
    count: usize,
    tables: Coefficients,
    basis: Basis,
) where
    Transform: Side<N>,
{
    const ROUND: i32 = 1 << (SECOND_SHIFT - 1);
    let stride = stride(plane);
    let out = state.planes[plane][y * stride + x..].chunks_mut(stride);
    if count == 0 {
        for (out, prediction) in out.zip(prediction) {
            out[..N].copy_from_slice(prediction);
        }
        return;
    }
    let vertical = Transform::inverse(basis.vertical_sine);
    let horizontal = Transform::inverse(basis.horizontal_sine);
    let mut spectrum = [[0; N]; N];
    let (mut rows, mut cols) = (0, 0);
    let (levels, steps) = (&levels[..N * N], &tables.steps[..N * N]);
    for index in &tables.scan[..count] {
        let index = usize::from(*index) % (N * N);
        let (row, col) = (index / N, index % N);
        let scaled = i32::from(levels[index]) * i32::from(steps[index]);
        spectrum[row][col] = clamp((scaled + (1 << (STEP_SHIFT - 1))) >> STEP_SHIFT);
        rows = rows.max(row + 1);
        cols = cols.max(col + 1);
    }
    if count == 1 && basis == Basis::COSINE {
        // Only a level: the same value everywhere.
        let weight = i32::from(vertical[0][0]);
        let once = (weight * i32::from(spectrum[0][0]) + (1 << (FIRST_SHIFT - 1))) >> FIRST_SHIFT;
        let value = clamp((once * weight + ROUND) >> SECOND_SHIFT);
        for (out, prediction) in out.zip(prediction) {
            let out: &mut [i16; N] = out.first_chunk_mut().expect("a block row");
            for i in 0..N {
                out[i] = prediction[i].saturating_add(value).clamp(0, 255);
            }
        }
        return;
    }
    let mut half = [[0; N]; N];
    let cosine = !basis.vertical_sine;
    match cols {
        0..=8 => columns::<N, 8>(vertical, cosine, &spectrum, rows, &mut half),
        9..=16 => columns::<N, 16>(vertical, cosine, &spectrum, rows, &mut half),
        _ => columns::<N, N>(vertical, cosine, &spectrum, rows, &mut half),
    }
    for ((out, prediction), half) in out.zip(prediction).zip(&half) {
        let mut sum = [ROUND; N];
        for (weight, basis) in half[..cols].iter().zip(horizontal) {
            add(&mut sum, *weight, basis);
        }
        let out: &mut [i16; N] = out.first_chunk_mut().expect("a block row");
        for i in 0..N {
            out[i] = prediction[i]
                .saturating_add(clamp(sum[i] >> SECOND_SHIFT))
                .clamp(0, 255);
        }
    }
}

/// From a step's sixteenths to a coefficient's fraction bits.
const STEP_SHIFT: i32 = STEP_ONE.ilog2() as i32 - COEFFICIENT_BITS;
