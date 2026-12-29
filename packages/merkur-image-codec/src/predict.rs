//! What a block probably looks like, from finished samples: continued from its edges,
//! derived from its luma, or copied from an area that already appeared.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    reason = "places are inside a block of 32 and a mean lies between the samples it is of"
)]

use crate::state::{FULL_CHROMA, HALF_CHROMA, HALF_STRIDE, LUMA, STRIDE, State, Vector};
use crate::tables::Basis;

pub type Samples<const N: usize> = [[i16; N]; N];

pub const MODES: usize = 11;

/// Finished samples around a block. `above[1..]` runs right along the row above and
/// `left[1..]` down the column to the left, both twice the block's side; entry 0 of each
/// is the corner.
pub struct Edges {
    above: [i16; 68],
    left: [i16; 68],
}

/// The planes that are half as wide as the tile.
const fn is_half(plane: usize) -> bool {
    plane == HALF_CHROMA || plane == HALF_CHROMA + 1
}

pub const fn stride(plane: usize) -> usize {
    if is_half(plane) { HALF_STRIDE } else { STRIDE }
}

/// Reads the edges of the block at `(x, y)` in the plane's own samples.
pub fn edges<const N: usize>(state: &State, plane: usize, x: usize, y: usize) -> Edges {
    let (scale, stride) = (if is_half(plane) { 2 } else { 1 }, stride(plane));
    let cell = 8 / scale;
    let samples = &state.planes[plane];
    let mut out = Edges {
        above: [128; 68],
        left: [128; 68],
    };
    if y > 0 {
        let row = &samples[(y - 1) * stride + x..];
        let mut known = N;
        while known < 2 * N && state.is_done((x + known) * scale, y * scale - 1) {
            known += cell;
        }
        out.above[1..=known].copy_from_slice(&row[..known]);
        let last = out.above[known];
        out.above[known + 1..2 * N + 3].fill(last);
    }
    if x > 0 {
        let mut known = N;
        while known < 2 * N && state.is_done(x * scale - 1, (y + known) * scale) {
            known += cell;
        }
        for (row, out) in out.left[1..=known].iter_mut().enumerate() {
            *out = samples[(y + row) * stride + x - 1];
        }
        let last = out.left[known];
        out.left[known + 1..2 * N + 3].fill(last);
    }
    let corner = match (x > 0, y > 0) {
        (true, true) => samples[(y - 1) * stride + x - 1],
        (true, false) => {
            let nearest = out.left[1];
            out.above[..2 * N + 3].fill(nearest);
            nearest
        }
        (false, _) => {
            let nearest = out.above[1];
            out.left[..2 * N + 3].fill(nearest);
            nearest
        }
    };
    out.above[0] = corner;
    out.left[0] = corner;
    out
}

#[inline(always)]
fn blend<const N: usize>(edge: &[i16], start: usize, part: i16, out: &mut [i16; N]) {
    let near: &[i16; N] = edge[start..].first_chunk().expect("an edge is long enough");
    let far: &[i16; N] = edge[start + 1..]
        .first_chunk()
        .expect("an edge is long enough");
    for i in 0..N {
        out[i] = (near[i] * (64 - part) + far[i] * part + 32) >> 6;
    }
}

/// Continues an edge away from the corner, `slope` sixty-fourths sideways per row.
#[inline(always)]
fn along<const N: usize>(edge: &[i16; 68], slope: usize, out: &mut Samples<N>) {
    for (row, out) in out.iter_mut().enumerate() {
        let at = (row + 1) * slope;
        blend(edge, at / 64 + 1, (at % 64) as i16, out);
    }
}

/// Continues an edge towards the corner; past it, the corner repeats.
#[inline(always)]
fn against<const N: usize>(edge: &[i16; 68], slope: usize, out: &mut Samples<N>) {
    const CORNER: usize = 33;
    let mut line = [edge[0]; 68 + CORNER];
    line[CORNER..].copy_from_slice(edge);
    for (row, out) in out.iter_mut().enumerate() {
        let back = (row + 1) * slope;
        let whole = back.div_ceil(64).min(N + 1);
        blend(
            &line,
            CORNER + 1 - whole,
            (back.next_multiple_of(64) - back) as i16,
            out,
        );
    }
}

#[inline(always)]
fn transpose<const N: usize>(from: &Samples<N>, to: &mut Samples<N>) {
    for y in 0..N {
        for x in 0..N {
            to[y][x] = from[x][y];
        }
    }
}

/// Predicts a block from its edges. The mode numbers are symbols of the format.
#[inline(never)]
pub fn predict<const N: usize>(mode: u8, edges: &Edges, out: &mut Samples<N>) {
    let shift = N.trailing_zeros();
    let above: &[i16; N] = edges.above[1..].first_chunk().expect("an edge");
    let left: &[i16; N] = edges.left[1..].first_chunk().expect("an edge");
    let mut turned = [[0; N]; N];
    match mode {
        // The mean of both edges.
        0 => {
            let sum: i32 = above
                .iter()
                .chain(left)
                .map(|value| i32::from(*value))
                .sum();
            *out = [[((sum + N as i32) >> (shift + 1)) as i16; N]; N];
        }
        // A smooth surface through both edges and their far ends.
        1 => {
            let (right, bottom) = (above[N - 1], left[N - 1]);
            let side = N as i16;
            for y in 0..N {
                let (left, down) = (left[y], y as i16);
                for x in 0..N {
                    let across = x as i16;
                    let horizontal = (side - 1 - across) * left + (across + 1) * right;
                    let vertical = (side - 1 - down) * above[x] + (down + 1) * bottom;
                    out[y][x] =
                        (((horizontal + side / 2) >> shift) + ((vertical + side / 2) >> shift) + 1)
                            >> 1;
                }
            }
        }
        // Whichever neighbour the local gradient points at (Paeth).
        2 => {
            let corner = edges.above[0];
            for y in 0..N {
                let left = left[y];
                for x in 0..N {
                    let above = above[x];
                    let to_left = (above - corner).abs();
                    let to_above = (left - corner).abs();
                    let to_corner = (left + above - 2 * corner).abs();
                    out[y][x] = if to_left <= to_above && to_left <= to_corner {
                        left
                    } else if to_above <= to_corner {
                        above
                    } else {
                        corner
                    };
                }
            }
        }
        3 => *out = [*above; N],
        4 => {
            for (out, left) in out.iter_mut().zip(left) {
                *out = [*left; N];
            }
        }
        5 => along(&edges.above, 64, out),
        6 => along(&edges.above, 27, out),
        10 => {
            along(&edges.left, 27, &mut turned);
            transpose(&turned, out);
        }
        // Down and to the right: each pixel looks back to whichever edge its line meets.
        _ => {
            let (across, down) = match mode {
                7 => (27, 151),
                8 => (64, 64),
                _ => (151, 27),
            };
            let mut from_left = [[0; N]; N];
            against(&edges.left, down, &mut turned);
            transpose(&turned, &mut from_left);
            against(&edges.above, across, out);
            for (y, (out, from_left)) in out.iter_mut().zip(&from_left).enumerate() {
                let meets = ((y + 1) * across).saturating_sub(64).div_ceil(64).min(N);
                out[..meets].copy_from_slice(&from_left[..meets]);
            }
        }
    }
}

/// The transform a luma block uses follows from its prediction: the error grows away
/// from whichever edge predicted it.
#[inline(always)]
pub fn basis<const N: usize>(mode: u8) -> Basis {
    if N == 32 {
        return Basis::COSINE;
    }
    Basis {
        vertical_sine: matches!(mode, 2 | 3 | 5..=9),
        horizontal_sine: matches!(mode, 2 | 4 | 7..=10),
    }
}

/// Finished luma at a chroma block's resolution, times four, with its mean removed.
/// `(x, y)` is in luma samples.
pub fn luma_shape<const N: usize, const SHARP: bool>(
    state: &State,
    x: usize,
    y: usize,
    out: &mut Samples<N>,
) {
    let mut sum = 0;
    for (row, out) in out.iter_mut().enumerate() {
        if SHARP {
            let from: &[i16; N] = state.planes[LUMA][(y + row) * STRIDE + x..]
                .first_chunk()
                .expect("a block row");
            for i in 0..N {
                out[i] = from[i] * 4;
            }
        } else {
            let from = &state.planes[LUMA][(y + 2 * row) * STRIDE + x..];
            let (above, below) = (&from[..2 * N], &from[STRIDE..STRIDE + 2 * N]);
            for i in 0..N {
                out[i] = above[2 * i] + above[2 * i + 1] + below[2 * i] + below[2 * i + 1];
            }
        }
        sum += out.iter().map(|value| i32::from(*value)).sum::<i32>();
    }
    let mean = ((sum + (N * N / 2) as i32) >> (2 * N.trailing_zeros())) as i16;
    for value in out.as_flattened_mut() {
        *value -= mean;
    }
}

/// Adds the luma's shape to a flat chroma prediction, in eighths.
#[inline(always)]
pub fn add_luma_shape<const N: usize>(out: &mut Samples<N>, shape: &Samples<N>, eighths: i8) {
    for (out, shape) in out.iter_mut().zip(shape) {
        for i in 0..N {
            let change = (i32::from(eighths) * 4 * i32::from(shape[i]) + 16) >> 5;
            out[i] = (i32::from(out[i]) + change).clamp(0, 255) as i16;
        }
    }
}

fn source(x: usize, y: usize, [left, up]: Vector) -> (usize, usize) {
    (
        x.wrapping_add_signed(-isize::from(left)),
        y.wrapping_add_signed(-isize::from(up)),
    )
}

/// Copies finished luma for a block whose vector [`State::can_copy`] accepts.
pub fn copy_luma(state: &State, x: usize, y: usize, vector: Vector, out: &mut Samples<16>) {
    let (x, y) = source(x, y, vector);
    for (row, out) in out.iter_mut().enumerate() {
        out.copy_from_slice(&state.planes[LUMA][(y + row) * STRIDE + x..][..16]);
    }
}

/// Copies finished chroma for the same block, averaging where a vector is odd and the
/// chroma is at half resolution.
pub fn copy_chroma<const N: usize, const SHARP: bool>(
    state: &mut State,
    channel: usize,
    x: usize,
    y: usize,
    vector: Vector,
    out: &mut Samples<N>,
) {
    let (x, y) = source(x, y, vector);
    if SHARP {
        state.need_chroma(x, y, 16, 16);
        for (row, out) in out.iter_mut().enumerate() {
            let from = (y + row) * STRIDE + x;
            out.copy_from_slice(&state.planes[FULL_CHROMA + channel][from..from + N]);
        }
        return;
    }
    let samples = &state.planes[HALF_CHROMA + channel];
    let at = |row: usize, col: usize| samples[(y / 2 + row) * HALF_STRIDE + x / 2 + col];
    for (row, out) in out.iter_mut().enumerate() {
        for (col, out) in out.iter_mut().enumerate() {
            let (down, right) = (row + y % 2, col + x % 2);
            *out = (at(row, col) + at(down, col) + at(row, right) + at(down, right) + 2) >> 2;
        }
    }
}
