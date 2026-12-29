//! The forward transform, and choosing coefficients by what each costs and saves.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    clippy::too_many_lines,
    reason = "a level is capped by its type's largest magnitude, and the trellis is one loop over one block"
)]

use crate::entropy::SYMBOLS;
use crate::syntax::{contexts, count_symbol, magnitude_context};
use crate::tables::{Basis, STEP_ONE, Side, Transform, coefficients};

pub type Block<const N: usize> = [[f32; N]; N];
/// Symbol costs in bits by context.
pub type Costs = [[f32; SYMBOLS]];

#[inline(always)]
fn transpose<const N: usize>(from: &Block<N>, to: &mut Block<N>) {
    // In 4x4 parts, which SIMD registers transpose whole.
    for y in (0..N).step_by(4) {
        for x in (0..N).step_by(4) {
            let part: [[f32; 4]; 4] = std::array::from_fn(|i| {
                *from[y + i][x..]
                    .first_chunk()
                    .expect("sides are multiples of 4")
            });
            for i in 0..4 {
                let row = [part[0][i], part[1][i], part[2][i], part[3][i]];
                to[x + i][y..y + 4].copy_from_slice(&row);
            }
        }
    }
}

/// The weighted sum of some rows, four at a time: a sum of sums keeps the additions from
/// waiting on each other.
#[inline(always)]
fn weigh<const N: usize>(rows: &[[f32; N]], weights: &[f32; N], sum: &mut [f32; N]) {
    let (fours, rest) = rows.as_chunks::<4>();
    let (four_weights, rest_weights) = weights[..rows.len()].as_chunks::<4>();
    let mut total = [0.0; N];
    for ([a, b, c, d], [wa, wb, wc, wd]) in fours.iter().zip(four_weights) {
        for i in 0..N {
            total[i] += (wa * a[i] + wb * b[i]) + (wc * c[i] + wd * d[i]);
        }
    }
    for (row, weight) in rest.iter().zip(rest_weights) {
        for i in 0..N {
            total[i] += weight * row[i];
        }
    }
    *sum = total;
}

/// Transforms every column in place. Cosine functions are even or odd about the middle,
/// and the even ones are a transform of half the size, so a cosine pass folds again and
/// again.
#[inline(always)]
fn columns<const N: usize>(
    basis: &Block<N>,
    cosine: bool,
    block: &mut Block<N>,
    room: &mut Block<N>,
) {
    if !cosine {
        *room = *block;
        for (to, weights) in block.iter_mut().zip(basis) {
            weigh(room, weights, to);
        }
        return;
    }
    // The even part collects at the front of `block`, the odd parts in `room`: first the
    // largest, in its second half, then ever smaller ones before it.
    let mut side = N;
    while side > 1 {
        let half = side / 2;
        for near in 0..half {
            let (above, below) = (block[near], block[side - 1 - near]);
            for i in 0..N {
                block[near][i] = above[i] + below[i];
                room[half + near][i] = above[i] - below[i];
            }
        }
        side = half;
    }
    let level = block[0];
    weigh(&[level], &basis[0], &mut block[0]);
    let (mut half, mut first) = (N / 2, 1);
    while half > 0 {
        for k in (first..N).step_by(2 * first) {
            weigh(&room[half..2 * half], &basis[k], &mut block[k]);
        }
        half /= 2;
        first *= 2;
    }
}

/// Transforms a block in place, using `room` for its steps.
#[inline(never)]
pub fn forward<const N: usize>(block: &mut Block<N>, room: &mut Block<N>, basis: Basis)
where
    Transform: Side<N>,
{
    let vertical = Transform::forward(basis.vertical_sine);
    let horizontal = Transform::forward(basis.horizontal_sine);
    columns(vertical, !basis.vertical_sine, block, room);
    transpose(block, room);
    // `room` now holds the turned block, and `block` becomes the room.
    columns(horizontal, !basis.horizontal_sine, room, block);
    transpose(room, block);
}

/// Sums `value` over a block in eight independent lanes.
#[inline(always)]
pub fn sum<const N: usize>(block: &Block<N>, value: impl Fn(f32) -> f32) -> f32 {
    let mut lanes = [0.0; 8];
    for values in block.as_flattened().as_chunks::<8>().0 {
        for i in 0..8 {
            lanes[i] += value(values[i]);
        }
    }
    lanes.iter().sum()
}

/// What a block's coefficients are coded under.
pub struct Coding<'a> {
    pub costs: &'a Costs,
    pub is_chroma: bool,
    pub energy: usize,
    pub strength: usize,
    /// Squared error one bit has to save.
    pub lambda: f32,
}

/// Chooses each coefficient's level, and where the block ends, in coding order: the
/// cheapest of zero, rounding down and rounding up, given what is already chosen.
/// Returns the block's cost, error plus `lambda` times bits.
#[inline(never)]
pub fn quantize<const N: usize>(
    coding: &Coding,
    magnitudes: &mut [u8; 34 * 35],
    block: &Block<N>,
    levels: &mut [i16],
    count: &mut usize,
) -> f32
where
    Transform: Side<N>,
{
    let (costs, lambda) = (coding.costs, coding.lambda);
    let size = Transform::SIZE;
    let family = size * 2 + usize::from(coding.is_chroma);
    let width = N + 2;
    let tables = coefficients(size, coding.strength);
    let (scan, padded) = (&tables.scan[..N * N], &tables.padded[..N * N]);
    let (class, steps) = (&tables.class[..N * N], &tables.steps[..N * N]);
    let (block, levels) = (block.as_flattened(), &mut levels[..N * N]);

    let count_bits = |count: usize| {
        let symbol = count_symbol(count);
        let mut bits = costs[contexts::COUNT + family * 8 + coding.energy][symbol % SYMBOLS];
        if symbol > 1 {
            let length = symbol - 1;
            let high = count >> (length - 1) & 1;
            bits += costs[contexts::COUNT_REST + family * 12 + symbol.min(11)][high];
            bits += (length - 1) as f32;
        }
        bits * lambda
    };
    let level_bits = |context: usize, value: u32| {
        if value < 15 {
            costs[context][value as usize]
        } else {
            costs[context][15] + 2.0 * (value - 14).ilog2() as f32 + 1.0
        }
    };
    let error = |value: f32, step: f32, level: u32| {
        let error = value - level as f32 * step;
        error * error
    };

    let energy: f32 = {
        let mut lanes = [0.0; 8];
        for values in block.as_chunks::<8>().0 {
            for i in 0..8 {
                lanes[i] += values[i] * values[i];
            }
        }
        lanes.iter().sum()
    };
    let nothing = energy + count_bits(0);

    // Coefficients under half a step at the end are zero whatever happens.
    let mut end = N * N;
    let mut dropped = 0.0;
    while end > 0 {
        let index = usize::from(scan[end - 1]);
        if block[index].abs() * (2 * STEP_ONE) as f32 >= f32::from(steps[index]) {
            break;
        }
        dropped += block[index] * block[index];
        end -= 1;
    }
    *count = 0;
    if end == 0 {
        return nothing;
    }

    magnitudes[..width * width + width].fill(0);
    let mut best = f32::INFINITY;
    let mut best_end = 0;
    for place in (0..end).rev() {
        let index = usize::from(scan[place]) % (N * N);
        let at = usize::from(padded[place]);
        let value = block[index].abs();
        let step = f32::from(steps[index]) / STEP_ONE as f32;
        let zeroed = value * value;
        let low = (value / step) as u32;
        let is_near = value * 2.0 >= step;
        let class = family * 6 + usize::from(class[index]);

        let mut cost = f32::INFINITY;
        let mut level = 0;
        if best < f32::INFINITY {
            let context =
                contexts::MAGNITUDE + class * 10 + magnitude_context(magnitudes, at, width);
            if low <= 2 {
                cost = zeroed + lambda * costs[context][0];
            }
            if !is_near {
                best += cost;
                dropped += zeroed;
                magnitudes[at] = 0;
                levels[index] = 0;
                continue;
            }
            let mut offer = |candidate: u32| {
                let bits = level_bits(context, candidate) + 1.0;
                let offered = error(value, step, candidate) + lambda * bits;
                if offered < cost {
                    (cost, level) = (offered, candidate);
                }
            };
            if low > 0 {
                offer(low);
            }
            if value - low as f32 * step > 0.4 * step {
                offer(low + 1);
            }
        }
        if is_near {
            // The block could also end here, dropping everything after.
            let mut last_cost = f32::INFINITY;
            let mut last = 0;
            for candidate in [low.max(1), low + 1] {
                let bits = level_bits(contexts::LAST + class, candidate - 1) + 1.0;
                let offered = error(value, step, candidate) + lambda * bits;
                if offered < last_cost {
                    (last_cost, last) = (offered, candidate);
                }
            }
            let ending = last_cost + dropped + count_bits(place + 1);
            if ending < best + cost {
                if best_end > 0 {
                    magnitudes[..width * width].fill(0);
                }
                (best, cost, level, best_end) = (ending, 0.0, last, place + 1);
            }
        }
        best += cost;
        dropped += zeroed;
        magnitudes[at] = level.min(15) as u8;
        levels[index] = if block[index] < 0.0 {
            -(level as i32) as i16
        } else {
            level as i16
        };
    }
    if nothing <= best {
        return nothing;
    }
    *count = best_end;
    best
}
