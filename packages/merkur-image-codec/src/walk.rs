//! One pass over a tile's pixels in reading order, the same for both ends.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    reason = "sums wrap to 16 bits on purpose, and an error's size and sign share a word"
)]

use crate::entropy::Coder;
use crate::plan::{Plan, Style};
use crate::predict::{CHANNELS, KIND, Line, MARGIN, STRIDE, Taps, bound, join, split, taps};
use crate::state::{State, colour, learn, places, trust};

/// Where each kind of symbol keeps its contexts.
pub mod contexts {
    /// Which guess names the pixel: by trust in both slots, whether they agree, and which
    /// neighbours are equal.
    pub const GUESS: usize = 0;
    /// Whether the row goes on in one colour: by how far the row above does.
    pub const RUN: usize = GUESS + 512;
    /// An error: by channel, the size of the error before it and how busy it is there.
    pub const ERROR: usize = RUN + 8;
    /// How long a large error is: by channel and how many low bits it leaves out.
    pub const LONG: usize = ERROR + 4 * 4 * 16;
    /// Green in a tile of few colours, high half and low half.
    pub const HIGH: usize = LONG + 4 * 8;
    pub const LOW: usize = HIGH + 16;
    /// Whether the colour that last had this green has it again.
    pub const SAME: usize = LOW + 16;
    pub const ALL: usize = SAME + 8;
}

/// The symbol for a pixel no guess names, and for an error too large for one symbol.
const NONE: usize = 15;
/// How busy a colour's differences count as in a tile of few colours.
const FEW_NOISE: usize = 9;

/// Walks rows `rows` of the tile. A writer finds the pixels in the state; a reader leaves
/// them there.
pub fn walk<C: Coder>(coder: &mut C, state: &mut State, plan: &Plan, rows: std::ops::Range<usize>) {
    let taps = taps(&plan.weights);
    for y in rows {
        if y > 0 {
            state.extend(y);
        }
        if plan.style == Style::Smooth {
            smooth_row(coder, state, plan, &taps, y);
        } else {
            row(coder, state, plan, &taps, y);
        }
        state.lines.rotate_right(1);
    }
}

/// Kept apart from its caller, like the other row, so that its loop has every register.
#[inline(never)]
fn smooth_row<C: Coder>(coder: &mut C, state: &mut State, plan: &Plan, taps: &Taps, y: usize) {
    let cross = plan.cross.map(i32::from);
    let [line, n, nn] = &mut state.lines;
    state.ahead.look(n, nn, &plan.weights, state.channels);
    let row = &mut state.pixels[State::row(y)..][..state.width];
    for (x, pixel) in row.iter_mut().enumerate() {
        *pixel = predicted(
            coder,
            line,
            &state.ahead,
            x,
            *pixel,
            state.channels,
            taps,
            cross,
        );
    }
}

#[inline(never)]
fn row<C: Coder>(coder: &mut C, state: &mut State, plan: &Plan, taps: &Taps, y: usize) {
    let State {
        width,
        channels,
        pixels,
        lines: [line, n_line, nn_line],
        ahead,
        slots,
        recent,
        shades,
        ..
    } = state;
    let (width, channels) = (*width, *channels);
    let cross = plan.cross.map(i32::from);
    let mut looked = false;
    let mut refused = false;
    let mut x = 0;
    while x < width {
        let at = State::row(y) + x;
        let up = at - STRIDE;
        let (w, n, nw, ne) = (pixels[at - 1], pixels[up], pixels[up - 1], pixels[up + 1]);
        if w == n && w == nw && w == ne && !refused {
            let length = 1 + pixels[up + 1..up + width - x]
                .iter()
                .take_while(|pixel| **pixel == w)
                .count();
            let far = match length {
                1..=2 => 0,
                3..=8 => 1,
                9..=32 => 2,
                _ => 3,
            };
            let context = contexts::RUN + far * 2 + usize::from(pixels[up - STRIDE] == w);
            let goes_on = !C::READS && pixels[at..at + length].iter().all(|pixel| *pixel == w);
            if coder.symbol(context, usize::from(goes_on)) == 1 {
                pixels[at..at + length].fill(w);
                let from = MARGIN + x;
                for channel in 0..channels {
                    let value = line.value[channel][from - 1];
                    line.value[channel][from..from + length].fill(value);
                    line.error[channel][from..from + length].fill(0);
                }
                x += length;
                continue;
            }
            refused = true;
        }
        let around = [
            w,
            n,
            ne,
            nw,
            pixels[at - 2],
            pixels[up - STRIDE],
            pixels[up - 2],
            pixels[up - STRIDE + 1],
        ];
        let places = places(around);
        let seen = [slots[0][places[0]], slots[1][places[1]]];
        let equal = usize::from(w == n)
            | usize::from(n == ne) << 1
            | usize::from(w == nw) << 2
            | usize::from(n == nw) << 3;
        // Where nothing is equal and no slot has been right, a guess is not worth asking for.
        let guesses = equal != 0 || trust(seen[0]) >= 2 || trust(seen[1]) >= 2;
        let mut value = pixels[at];
        let mut guessed = false;
        if guesses {
            let symbol = guess(coder, seen, equal, [w, n, ne, nw], recent, value);
            if let Some(found) = symbol {
                value = found;
                guessed = true;
            }
        }
        if guessed {
            keep(line, x, value, channels);
        } else if plan.style == Style::Few {
            value = one_of_few(coder, line, shades, x, value, [w, n]);
        } else {
            if !looked {
                ahead.look(n_line, nn_line, &plan.weights, channels);
                looked = true;
            }
            value = predicted(coder, line, ahead, x, value, channels, taps, cross);
        }
        pixels[at] = value;
        // Translucent colours seldom recur, and a slot has no room for alpha.
        if value >> 24 == 255 {
            for (slots, place) in slots.iter_mut().zip(places) {
                slots[place] = learn(slots[place], value);
            }
        }
        if value != w {
            refused = false;
            if guesses {
                to_front(recent, value);
            }
        }
        x += 1;
    }
}

/// Records a pixel a guess named, which has no error.
#[inline(always)]
fn keep(line: &mut Line, x: usize, value: u32, channels: usize) {
    let mut parts = split(value);
    if value == 0 && channels == CHANNELS {
        // A clear pixel has no colour; the one beside it is the better hint.
        for (channel, part) in parts.iter_mut().enumerate().take(CHANNELS - 1) {
            *part = line.value[channel][MARGIN + x - 1];
        }
    }
    for (channel, part) in parts.into_iter().enumerate().take(channels) {
        line.value[channel][MARGIN + x] = part;
        line.error[channel][MARGIN + x] = 0;
    }
}

/// Puts a colour first among the recent ones, in place of itself or of the oldest.
#[inline(always)]
fn to_front(recent: &mut [u32; 8], value: u32) {
    let found = recent
        .iter()
        .position(|recent| *recent == value)
        .unwrap_or(7);
    recent.copy_within(0..found, 1);
    recent[0] = value;
}

/// Codes which of the colours its surroundings suggest a pixel has, if any.
#[inline(always)]
fn guess<C: Coder>(
    coder: &mut C,
    seen: [u32; 2],
    equal: usize,
    [w, n, ne, nw]: [u32; 4],
    recent: &[u32; 8],
    value: u32,
) -> Option<u32> {
    const LEVEL: [usize; 8] = [0, 1, 2, 2, 3, 3, 3, 3];
    let level = [
        LEVEL[trust(seen[0]) as usize],
        LEVEL[trust(seen[1]) as usize],
    ];
    let agree = level[0] > 0 && level[1] > 0 && colour(seen[0]) == colour(seen[1]);
    let context =
        contexts::GUESS + ((level[0] * 4 + level[1]) * 2 + usize::from(agree)) * 16 + equal;
    let [a, b, c, d, e, f, g, h] = *recent;
    let colours = [
        colour(seen[0]),
        colour(seen[1]),
        w,
        n,
        ne,
        nw,
        a,
        b,
        c,
        d,
        e,
        f,
        g,
        h,
        0xff00_0000,
        0,
    ];
    let symbol = if C::READS {
        0
    } else {
        let mut right = 1u32 << NONE;
        for (symbol, colour) in colours[..14].iter().enumerate() {
            right |= u32::from(*colour == value) << symbol;
        }
        // An empty slot suggests nothing.
        right &= !(u32::from(level[0] == 0) | u32::from(level[1] == 0) << 1);
        right.trailing_zeros() as usize
    };
    let symbol = coder.symbol(context, symbol);
    (symbol != NONE).then(|| colours[symbol % 16])
}

/// The size of an error, for the channel after it.
#[inline(always)]
fn size(error: u32) -> usize {
    static SIZE: [u8; 32] = [
        0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3,
        3, 3,
    ];
    usize::from(SIZE[error.min(31) as usize])
}

/// How busy it is around a pixel, in 16 steps.
static STEPS: [u8; 1024] = {
    const FROM: [usize; 15] = [1, 3, 6, 10, 16, 24, 34, 48, 68, 96, 136, 192, 272, 400, 600];
    let mut out = [0; 1024];
    let mut noise = 0;
    while noise < 1024 {
        let mut step = 0;
        while step < 15 && noise >= FROM[step] {
            step += 1;
        }
        out[noise] = step as u8;
        noise += 1;
    }
    out
};

/// Codes an error: its high part as a symbol, and the low bits busy places leave to chance.
#[inline(always)]
fn error<C: Coder>(coder: &mut C, channel: usize, before: usize, step: usize, value: i32) -> i32 {
    static LOW_BITS: [u8; 16] = [0, 0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5];
    // Its sign goes below its size.
    let folded = (value << 1 ^ value >> 31) as u32;
    let low = u32::from(LOW_BITS[step % 16]);
    let symbol = (folded >> low).min(NONE as u32) as usize;
    let symbol = coder.symbol(contexts::ERROR + (channel * 4 + before) * 16 + step, symbol);
    let high = if symbol == NONE {
        let more = (folded >> low).wrapping_sub(NONE as u32 - 1);
        let length = if C::READS { 0 } else { more.ilog2() };
        let context = contexts::LONG + channel * 8 + low as usize;
        // No error needs more, but a damaged object can say so.
        let length = (coder.symbol(context, length as usize) as u32).min(10 - low);
        NONE as u32 - 1 + (1 << length | coder.raw(more & ((1 << length) - 1), length))
    } else {
        symbol as u32
    };
    let folded = high << low | coder.raw(folded & ((1 << low) - 1), low);
    (folded >> 1) as i32 ^ -((folded & 1) as i32)
}

/// Codes a pixel as what a prediction from its neighbours got wrong.
#[inline(always)]
#[expect(
    clippy::too_many_arguments,
    reason = "it is a loop's body, shared by two loops"
)]
fn predicted<C: Coder>(
    coder: &mut C,
    line: &mut Line,
    ahead: &crate::predict::Ahead,
    x: usize,
    value: u32,
    channels: usize,
    taps: &Taps,
    cross: [i32; 3],
) -> u32 {
    coder.refill();
    let want = split(value);
    let taps = &taps[usize::from(ahead.class[x]) % 4];
    let at = x + MARGIN;
    let mut got = [0, 0, 0, 255];
    // What the errors so far say about the channels to come, in 64ths.
    let mut follows = [0; CHANNELS];
    let mut before = 0;
    for channel in 0..channels {
        let kind = KIND[channel];
        let values = &mut line.value[channel];
        let errors = &mut line.error[channel];
        let beside = i32::from(taps[0][kind]) * i32::from(values[at - 1])
            + i32::from(taps[4][kind]) * i32::from(values[at - 2]);
        let guess = (i32::from(ahead.sum[channel][x]) + beside) as i16 >> 6;
        let guess = bound(channel, guess + ((follows[channel] + 32) >> 6) as i16);
        let noise = i32::from(ahead.noise[channel][x]) + 2 * i32::from(errors[at - 1]);
        let step = usize::from(STEPS[noise.min(1023) as usize % 1024]);
        let off = error(
            coder,
            channel,
            before,
            step,
            i32::from(want[channel]) - i32::from(guess),
        );
        let mut part = guess.wrapping_add(off as i16);
        if C::READS {
            part = bound(channel, part);
        }
        got[channel] = part;
        values[at] = part;
        match channel {
            0 => (follows[1], follows[2]) = (off * cross[0], off * cross[1]),
            1 => follows[2] += off * cross[2],
            _ => {}
        }
        let off = off.unsigned_abs();
        errors[at] = off.min(255) as i16;
        before = size(off);
    }
    if C::READS { join(got) } else { value }
}

/// Codes a pixel of a tile that has few colours: its green, then whether the colour that
/// last had that green has it again, and if not, how it differs.
#[inline(never)]
fn one_of_few<C: Coder>(
    coder: &mut C,
    line: &mut Line,
    shades: &mut [u32; 256],
    x: usize,
    value: u32,
    [w, n]: [u32; 2],
) -> u32 {
    coder.refill();
    let green = |pixel: u32| (pixel >> 8 & 255) as usize;
    let near = (green(w) >> 6) * 4 + (green(n) >> 6);
    let high = coder.symbol(contexts::HIGH + near, green(value) >> 4);
    let low = coder.symbol(contexts::LOW + high, green(value) & 15);
    let this = high * 16 + low;
    let slot = shades[this];
    let same = trust(slot) > 0
        && coder.symbol(
            contexts::SAME + trust(slot) as usize,
            usize::from(!C::READS && colour(slot) == value),
        ) == 1;
    let mut found = if C::READS { colour(slot) } else { value };
    if !same {
        let want = split(value);
        let guess = split(if trust(slot) > 0 {
            slot
        } else if green(w).abs_diff(this) < green(n).abs_diff(this) {
            w
        } else {
            n
        });
        let mut got = [this as i16, 0, 0, 255];
        let mut before = 3;
        for channel in 1..3 {
            let off = i32::from(want[channel]) - i32::from(guess[channel]);
            let off = error(coder, channel, before, FEW_NOISE, off);
            got[channel] = bound(channel, guess[channel].wrapping_add(off as i16));
            before = size(off.unsigned_abs());
        }
        if C::READS {
            found = join(got);
        }
    }
    let trust = if same { (trust(slot) + 1).min(7) } else { 1 };
    shades[this] = found & 0xff_ffff | trust << 24;
    let at = x + MARGIN;
    for (channel, part) in split(found).into_iter().enumerate().take(CHANNELS - 1) {
        line.error[channel][at] = (part - line.value[channel][at - 1]).abs();
        line.value[channel][at] = part;
    }
    found
}
