//! Guessing a pixel's channels from the pixels around it, and how far off to expect the
//! guess. Whatever depends only on the rows above is worked out a row at a time, which SIMD
//! lanes can do.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "channels wrap to bytes on purpose, and a class is below 4"
)]

use crate::MAX_SIDE;
use crate::plan::{CLASSES, KINDS, TAPS, Weights};

/// Samples kept beside a row, on each side, for neighbours that lie outside the tile.
pub const MARGIN: usize = 4;
pub const STRIDE: usize = MAX_SIDE + 2 * MARGIN + 6;
pub type Row = [i16; STRIDE];

/// Green, red less green, blue less green, alpha.
pub const CHANNELS: usize = 4;
pub const KIND: [usize; CHANNELS] = [0, 1, 1, 2];
/// The least a channel can be. The most is 255 for all.
const LEAST: [i16; CHANNELS] = [0, -255, -255, 0];

// Written out: `array::map` becomes a call in a build without link-time optimization, and
// these run for every pixel.
#[inline(always)]
pub fn split(pixel: u32) -> [i16; CHANNELS] {
    let channel = |at: u32| (pixel >> at & 255) as i16;
    let green = channel(8);
    [green, channel(0) - green, channel(16) - green, channel(24)]
}

#[inline(always)]
pub fn join([green, red, blue, alpha]: [i16; CHANNELS]) -> u32 {
    u32::from_le_bytes([
        (green + red) as u8,
        green as u8,
        (green + blue) as u8,
        alpha as u8,
    ])
}

/// A channel's value in its range, which only a damaged object can leave.
#[inline(always)]
pub fn bound(channel: usize, value: i16) -> i16 {
    value.max(LEAST[channel]).min(255)
}

/// Channels of one row, and how far off each guess was.
#[derive(Clone, PartialEq, Eq)]
pub struct Line {
    pub value: [Row; CHANNELS],
    pub error: [Row; CHANNELS],
}

impl Line {
    pub const EMPTY: Self = Self {
        value: [[0; STRIDE]; CHANNELS],
        error: [[0; STRIDE]; CHANNELS],
    };
}

/// Which weights fit a pixel, from the green above it: 1 where it changes along x, 2 where
/// it changes along y, 3 where it is calm, 0 otherwise.
#[inline(always)]
pub fn class(n: i16, nw: i16, ne: i16, nn: i16) -> i16 {
    let across = (n - nw).abs() + (n - ne).abs();
    let down = 2 * (n - nn).abs();
    let mask = |condition: bool| -i16::from(condition);
    let calm = mask(across + down < 8);
    let ways =
        mask(across > down + (down >> 1) + 2) & 1 | mask(down > across + (across >> 1) + 2) & 2;
    3 & calm | ways & !calm
}

/// Weights by class, tap and kind, the order in which a pixel needs them.
pub type Taps = [[[i16; KINDS]; TAPS]; CLASSES];

pub fn taps(weights: &Weights) -> Taps {
    std::array::from_fn(|class| {
        std::array::from_fn(|tap| std::array::from_fn(|kind| weights.0[kind][class][tap]))
    })
}

/// What the two rows above say about each pixel of the next.
#[derive(Clone, PartialEq, Eq)]
pub struct Ahead {
    /// The guess in 64ths, as far as these rows go. It wraps, as the rest of the sum does.
    pub sum: [Row; CHANNELS],
    /// How busy it is there.
    pub noise: [Row; CHANNELS],
    pub class: [u8; STRIDE],
}

impl Ahead {
    pub const EMPTY: Self = Self {
        sum: [[0; STRIDE]; CHANNELS],
        noise: [[0; STRIDE]; CHANNELS],
        class: [0; STRIDE],
    };

    /// Always works on a whole row of the largest tile: fixed lengths are what lets this
    /// run in SIMD lanes, and most tiles are that large.
    #[inline(never)]
    pub fn look(&mut self, n: &Line, nn: &Line, weights: &Weights, channels: usize) {
        type Whole = [i16; MAX_SIDE];
        // A row from `by` pixels right of the first pixel's left neighbour.
        fn cut(row: &Row, by: usize) -> &Whole {
            let from = &row[MARGIN - 1 + by..];
            from.first_chunk().expect("a row has margins")
        }
        let mut classes = [0i16; MAX_SIDE];
        {
            let row = &n.value[0];
            let (n, nw, ne, nn) = (cut(row, 1), cut(row, 0), cut(row, 2), cut(&nn.value[0], 1));
            for x in 0..MAX_SIDE {
                classes[x] = class(n[x], nw[x], ne[x], nn[x]);
            }
        }
        for (out, class) in self.class.iter_mut().zip(&classes) {
            *out = *class as u8;
        }
        let mut chosen = [[0i16; MAX_SIDE]; 4];
        for channel in 0..channels {
            // The two differences share their weights.
            if channel != 2 {
                for (chosen, tap) in chosen.iter_mut().zip([1, 2, 3, 5]) {
                    let by: [i16; CLASSES] =
                        std::array::from_fn(|class| weights.0[KIND[channel]][class][tap]);
                    for x in 0..MAX_SIDE {
                        let when = |class: i16| -i16::from(classes[x] == class);
                        chosen[x] =
                            by[0] & when(0) | by[1] & when(1) | by[2] & when(2) | by[3] & when(3);
                    }
                }
            }
            let row = &n.value[channel];
            let (v, w, e) = (cut(row, 1), cut(row, 0), cut(row, 2));
            let above = cut(&nn.value[channel], 1);
            let sum: &mut Whole = self.sum[channel]
                .first_chunk_mut()
                .expect("a row is longer");
            for x in 0..MAX_SIDE {
                sum[x] = (chosen[0][x].wrapping_mul(v[x]))
                    .wrapping_add(chosen[1][x].wrapping_mul(w[x]))
                    .wrapping_add(chosen[2][x].wrapping_mul(e[x]))
                    .wrapping_add(chosen[3][x].wrapping_mul(above[x]))
                    .wrapping_add(32);
            }
            let row = &n.error[channel];
            let (off, off_w, off_e) = (cut(row, 1), cut(row, 0), cut(row, 2));
            let noise: &mut Whole = self.noise[channel]
                .first_chunk_mut()
                .expect("a row is longer");
            for x in 0..MAX_SIDE {
                let slope = (v[x] - w[x]).abs() + (v[x] - e[x]).abs();
                noise[x] = 2 * off[x] + off_w[x] + off_e[x] + slope + (slope >> 1);
            }
        }
    }
}
