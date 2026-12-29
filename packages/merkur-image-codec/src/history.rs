//! Pixel coding: each pixel is guessed from what followed the same surroundings
//! earlier in the tile, then from its neighbours, then from the colours used last.
//!
//! The history knows nothing about what it sees. It keeps, for each arrangement of
//! neighbouring pixels, the value that came next the last time, so any detail that
//! recurs exactly (an outline, a dither pattern, a sprite, a glyph) costs little after
//! its first appearance. Area copies (`state::COPY`) cover recurrences this misses.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    reason = "a value has at most 24 bits, a place in the tables 17, and differences are taken modulo 256"
)]

use crate::colour::{channel, pack};
use crate::entropy::Coder;
use crate::state::{ALPHA_PIXELS, STRIDE, State};
use crate::syntax::contexts;

const SLOT_BITS: u32 = 13;
const SLOTS: usize = 1 << SLOT_BITS;
/// Resource bound: each of a superblock's 1024 pixels rewrites two slots, and a trial of
/// one more block rewrites 512 before it is undone.
const UNDO: usize = 2 * (1024 + 256);

pub const START_COLOURS: [u32; 8] = [
    0, 0xff_ffff, 0x80_8080, 0x20_2020, 0x40_4040, 0xc0_c0c0, 0xe0_e0e0, 0x10_1010,
];
pub const START_ALPHAS: [u32; 8] = [0, 255, 128, 64, 192, 32, 224, 16];

/// A slot holds a value in its low 24 bits and how often it was right, up to 7, above;
/// 0 means nothing has been seen.
const fn confidence(slot: u32) -> usize {
    (slot >> 24) as usize
}

const VALUE: u32 = 0xff_ffff;

pub struct History {
    /// The values used last, newest first.
    pub recent: [u32; 8],
    /// Slots by the hash of eight neighbours, then of the nearest four.
    slots: [Box<[u32]>; 2],
    /// Overwritten slots, newest last, while an encoder tries things out.
    undo: Vec<(u32, u32)>,
    recording: bool,
}

/// A point an encoder can return to.
pub struct Mark {
    at: usize,
    recent: [u32; 8],
    recording: bool,
}

impl History {
    pub const BYTES: usize = 2 * SLOTS * 4 + UNDO * 8;

    pub fn new() -> Self {
        Self {
            recent: [0; 8],
            slots: [(); 2].map(|()| vec![0; SLOTS].into_boxed_slice()),
            undo: Vec::with_capacity(UNDO),
            recording: false,
        }
    }

    pub fn begin(&mut self, recent: [u32; 8]) {
        self.recent = recent;
        for slots in &mut self.slots {
            slots.fill(0);
        }
    }

    pub fn wipe(&mut self) {
        self.begin([0; 8]);
        self.undo.resize(UNDO, (0, 0));
        self.undo.fill((0, 0));
        self.undo.clear();
    }

    #[cfg(test)]
    pub fn is_clear(&self) -> bool {
        self.recent == [0; 8] && self.slots.iter().flatten().all(|slot| *slot == 0)
    }

    /// Records changes from here until the mark is rolled back.
    pub fn mark(&mut self) -> Mark {
        Mark {
            at: self.undo.len(),
            recent: self.recent,
            recording: std::mem::replace(&mut self.recording, true),
        }
    }

    pub fn roll_back(&mut self, mark: &Mark) {
        for (slot, value) in self.undo.drain(mark.at..).rev() {
            self.slots[slot as usize / SLOTS][slot as usize % SLOTS] = value;
        }
        self.recent = mark.recent;
        self.recording = mark.recording;
    }

    #[inline(always)]
    pub fn learn(&mut self, look: &Look, value: u32) {
        for (table, slots) in self.slots.iter_mut().enumerate() {
            let at = look.slots[table];
            let slot = &mut slots[at];
            if self.recording {
                self.undo.push(((table * SLOTS + at) as u32, *slot));
            }
            *slot = match confidence(*slot) {
                0 => value | 1 << 24,
                seen if *slot & VALUE == value => value | (seen as u32 + 1).min(7) << 24,
                // A slot that was often right survives one surprise.
                4.. => *slot & VALUE | 2 << 24,
                _ => value | 1 << 24,
            };
        }
    }

    #[inline(always)]
    pub fn use_value(&mut self, value: u32) {
        let at = self.recent.iter().position(|recent| *recent == value);
        self.recent.copy_within(0..at.unwrap_or(7), 1);
        self.recent[0] = value;
    }
}

/// A 16x16 block of values with two rows above it, two columns to its left and one to
/// its right, so prediction never asks whether a neighbour exists.
pub type Window = [[u32; 19]; 18];

/// Lays out the window of the block at `(x, y)`. The block's own values are unset.
pub fn window<const ALPHA: bool>(state: &mut State, x: usize, y: usize) -> Window {
    let known_right = if ALPHA {
        // A superblock's alpha is coded before its colours, so all of the row above is
        // known except across from its last block.
        x + 16 < state.width && ((x / 16).is_multiple_of(2) || (y / 16).is_multiple_of(2))
    } else {
        state.need_rgb_edges(x, y);
        y > 0 && state.is_done(x + 16, y - 1)
    };
    let (values, start) = if ALPHA {
        (&state.alpha, state.alphas.recent[0])
    } else {
        (&state.rgb, state.colours.recent[0])
    };
    let mut out = [[start; 19]; 18];
    if y > 0 {
        for (row, out) in out[..2].iter_mut().enumerate() {
            let from = (y - 2 + row) * STRIDE + x;
            out[2..18].copy_from_slice(&values[from..from + 16]);
            out[18] = if known_right {
                values[from + 16]
            } else {
                out[17]
            };
            let left = if x > 0 {
                [values[from - 2], values[from - 1]]
            } else {
                [out[2]; 2]
            };
            out[..2].copy_from_slice(&left);
        }
    }
    if x > 0 {
        for (row, out) in out[2..].iter_mut().enumerate() {
            let from = (y + row) * STRIDE + x;
            out[..2].copy_from_slice(&values[from - 2..from]);
        }
        if y == 0 {
            let nearest = out[2][1];
            out[0].fill(nearest);
            out[1].fill(nearest);
        }
    } else if y > 0 {
        let nearest = out[1][2];
        for out in &mut out[2..] {
            out[..2].fill(nearest);
        }
    }
    out
}

/// What one pixel's surroundings suggest.
pub struct Look {
    pub left: u32,
    pub above: u32,
    corner: u32,
    right: u32,
    /// What the history holds for these surroundings.
    seen: [u32; 2],
    slots: [usize; 2],
    pub context: usize,
}

/// Looks around pixel `(x, y)` of a window's block.
#[inline(always)]
pub fn look(history: &History, window: &Window, x: usize, y: usize) -> Look {
    let x = x % 16;
    let (row, up, up2) = (&window[y + 2], &window[y + 1], &window[y]);
    let (left, left2) = (row[x + 1], row[x]);
    let (corner2, corner, above, right) = (up[x], up[x + 1], up[x + 2], up[x + 3]);
    let (above2, right2) = (up2[x + 2], up2[x + 3]);
    // Odd multipliers spread each neighbour over the hash; the hash is part of the format.
    let mix = |value: u32, factor: u32, turn: u32| {
        value
            .wrapping_add(0x5bd1_e995)
            .wrapping_mul(factor)
            .rotate_left(turn)
    };
    let near = mix(left, 0x9e37_79b1, 0)
        ^ mix(above, 0x85eb_ca77, 3)
        ^ mix(right, 0xc2b2_ae3d, 7)
        ^ mix(corner, 0x27d4_eb2f, 11);
    let wide = near
        ^ mix(left2, 0x1656_67b1, 5)
        ^ mix(above2, 0xd3a2_646d, 9)
        ^ mix(corner2, 0xfd70_46c5, 13)
        ^ mix(right2, 0xb55a_4f09, 17);
    let slots =
        [wide, near].map(|hash| (hash.wrapping_mul(0x9e37_79b1) >> (32 - SLOT_BITS)) as usize);
    let seen = [history.slots[0][slots[0]], history.slots[1][slots[1]]];
    const TRUST: [usize; 8] = [0, 1, 2, 2, 3, 3, 3, 3];
    let trust = seen.map(|slot| TRUST[confidence(slot) % 8]);
    let agree = trust[0] > 0 && trust[1] > 0 && (seen[0] ^ seen[1]) & VALUE == 0;
    let texture = usize::from(left == above)
        | usize::from(above == right) << 1
        | usize::from(left == corner) << 2;
    Look {
        left,
        above,
        corner,
        right,
        seen,
        slots,
        context: ((trust[0] * 4 + trust[1]) * 2 + usize::from(agree)) * 8 + texture,
    }
}

/// The symbol that says no guess is right and the value follows.
pub const LITERAL: usize = 15;

/// Offers each distinct guess with its symbol, likeliest first, until `take` accepts one.
#[inline(always)]
pub fn guesses(history: &History, look: &Look, mut take: impl FnMut(usize, u32) -> bool) {
    let mut made = [0; 16];
    let mut count = 0;
    let mut offer = |value: u32| {
        if made[..count].contains(&value) {
            return false;
        }
        made[count % 16] = value;
        count += 1;
        take(count - 1, value)
    };
    for slot in look.seen {
        if confidence(slot) > 0 && offer(slot & VALUE) {
            return;
        }
    }
    for value in [look.left, look.above, look.right, look.corner] {
        if offer(value) {
            return;
        }
    }
    for value in history.recent {
        if offer(value) {
            return;
        }
    }
}

/// How far the row above and the pixel to the left are all one colour, and the context
/// of whether this row continues it.
#[inline(always)]
pub fn flat_ahead(window: &Window, x: usize, y: usize) -> Option<(usize, usize)> {
    let up = &window[y + 1];
    let value = window[y + 2][x + 1];
    if up[x + 1..x + 4] != [value; 3] {
        return None;
    }
    let more = up[x + 4..].iter().take_while(|above| **above == value);
    let length = 1 + more.count();
    let class = match length {
        1..=2 => 0,
        3..=6 => 1,
        7..=14 => 2,
        _ => 3,
    };
    let deeper = usize::from(window[y][x + 2] == value);
    Some((length, class * 2 + deeper))
}

/// A wrapped 8-bit difference.
#[inline(always)]
fn difference<C: Coder>(coder: &mut C, context: usize, value: i32) -> i32 {
    let value = i32::from(value as i8);
    let folded = (value << 1 ^ value >> 31) as u32 & 255;
    let symbol = if folded < 8 {
        folded
    } else {
        8 + 28 - folded.leading_zeros()
    };
    let symbol = coder.symbol(context, symbol as usize) as u32;
    let folded = if symbol < 8 {
        symbol
    } else {
        let bits = (symbol - 8 + 3).min(7);
        1 << bits | coder.raw(folded & ((1 << bits) - 1), bits)
    };
    (folded >> 1) as i32 ^ -((folded & 1) as i32)
}

/// Each channel's median-edge prediction (as JPEG-LS): a plane, bounded by its neighbours.
#[inline(always)]
fn expected(left: i32, above: i32, corner: i32) -> i32 {
    (left + above - corner).clamp(left.min(above), left.max(above))
}

/// A colour no guess offered: green first, then what red and blue add to its error.
#[inline(always)]
pub fn literal_colour<C: Coder>(coder: &mut C, look: &Look, value: u32) -> u32 {
    let expected = [0, 1, 2].map(|index| {
        expected(
            channel(look.left, index),
            channel(look.above, index),
            channel(look.corner, index),
        )
    });
    let size = |error: i32| match error.abs() {
        0..=1 => 0,
        2..=7 => 1,
        8..=31 => 2,
        _ => 3,
    };
    let base = contexts::LITERAL;
    let green = difference(coder, base, channel(value, 1) - expected[1]);
    let red = channel(value, 0) - expected[0] - green;
    let red = difference(coder, base + 1 + size(green), red);
    let blue = channel(value, 2) - expected[2] - green;
    let context = base + 5 + size(red).min(2) * 3 + size(green).min(2);
    let blue = difference(coder, context, blue);
    pack([
        expected[0] + green + red,
        expected[1] + green,
        expected[2] + green + blue,
    ])
}

#[inline(always)]
fn literal_alpha<C: Coder>(coder: &mut C, look: &Look, value: u32) -> u32 {
    let slope = look.left.abs_diff(look.corner) + look.above.abs_diff(look.corner);
    let context = match slope {
        0..=2 => 0,
        3..=15 => 1,
        _ => 2,
    };
    let expected = expected(look.left as i32, look.above as i32, look.corner as i32);
    let context = contexts::ALPHA_PIXEL + (contexts::LITERAL - contexts::PIXEL) + context;
    (expected + difference(coder, context, value as i32 - expected)) as u32 & 255
}

/// Codes a 16x16 block of colours or alphas exactly, into its window. Where `visible`
/// is false nothing is coded and the value to the left repeats.
pub fn code_pixels<const ALPHA: bool, C: Coder>(
    history: &mut History,
    coder: &mut C,
    window: &mut Window,
    wanted: &[u32; 256],
    visible: impl Fn(usize) -> bool,
) {
    let base = if ALPHA {
        contexts::ALPHA_PIXEL
    } else {
        contexts::PIXEL
    };
    let run_base = base + (contexts::RUN - contexts::PIXEL);
    // After a run is refused, none is offered until the colour changes.
    let mut refused = false;
    for y in 0..16 {
        let mut x = 0;
        while x < 16 {
            let left = window[y + 2][x + 1];
            if !visible(y * 16 + x) {
                window[y + 2][x + 2] = left;
                x += 1;
                continue;
            }
            if !refused && let Some((length, context)) = flat_ahead(window, x, y) {
                let at = y * 16 + x;
                let holds =
                    !C::READS && (at..at + length).all(|i| wanted[i] == left || !visible(i));
                if coder.symbol(run_base + context, usize::from(holds)) == 1 {
                    window[y + 2][x + 2..x + 2 + length].fill(left);
                    x += length;
                    continue;
                }
                refused = true;
            }
            let look = look(history, window, x, y);
            let mut value = wanted[y * 16 + x];
            let mut symbol = LITERAL;
            if !C::READS {
                guesses(history, &look, |guess, offered| {
                    if offered == value {
                        symbol = guess;
                    }
                    offered == value
                });
            }
            let symbol = coder.symbol(base + look.context, symbol);
            if symbol == LITERAL {
                value = if ALPHA {
                    literal_alpha(coder, &look, value)
                } else {
                    literal_colour(coder, &look, value)
                };
            } else if C::READS {
                // A damaged object can name a guess that was never made.
                value = left;
                guesses(history, &look, |guess, offered| {
                    if guess == symbol {
                        value = offered;
                    }
                    guess == symbol
                });
            }
            if value != left {
                history.use_value(value);
                refused = false;
            }
            history.learn(&look, value);
            window[y + 2][x + 2] = value;
            x += 1;
        }
        // The pixel past the row's end is not known yet; its left neighbour stands in.
        window[y + 2][18] = window[y + 2][17];
    }
}

/// Codes a block's alpha exactly.
pub fn code_alpha_pixels<C: Coder>(
    state: &mut State,
    coder: &mut C,
    x: usize,
    y: usize,
    alpha: &mut [u32; 256],
) {
    let mut window = window::<true>(state, x, y);
    code_pixels::<true, C>(&mut state.alphas, coder, &mut window, alpha, |_| true);
    for (row, out) in alpha.as_chunks_mut::<16>().0.iter_mut().enumerate() {
        out.copy_from_slice(&window[row + 2][2..18]);
    }
}

/// A block's alpha when some of its pixels may be invisible.
pub fn mixed_alpha(state: &State, x: usize, y: usize) -> Option<[u32; 256]> {
    let mixed = state.has_alpha && state.alpha_kinds[crate::state::block(x, y)] >= ALPHA_PIXELS;
    mixed.then(|| std::array::from_fn(|i| state.alpha[(y + i / 16) * STRIDE + x + i % 16]))
}
