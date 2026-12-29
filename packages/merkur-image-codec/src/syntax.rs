//! The format: one walk over a tile's superblocks that writes, reads, prices or
//! replays them, depending on its [`Coder`].
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    reason = "symbols are below 16, vectors and samples below 2^9, and a magnitude is capped before it is negated"
)]

use crate::colour;
use crate::entropy::Coder;
use crate::history::{code_alpha_pixels, code_pixels, mixed_alpha, window};
use crate::predict::{
    MODES, add_luma_shape, basis, copy_chroma, copy_luma, edges, luma_shape, predict,
};
use crate::state::{
    ALPHA, ALPHA_PIXELS, ALPHA_TRANSFORM, CLEAR, COPY, FLAT, FULL_CHROMA, HALF_CHROMA, HALF_STRIDE,
    LUMA, NO_MODE, OPAQUE, PIXELS, STRIDE, State, TRANSFORM_8, TRANSFORM_16, Vector, WHOLE, block,
};
use crate::tables::{
    ALPHA_STRENGTH, Basis, MIDDLE_STRENGTH, STRENGTHS, Side, Transform, coefficients,
};
use crate::transform::rebuild;

/// Where each kind of symbol's contexts start. The start table is laid out this way.
pub mod contexts {
    pub const SPLIT: usize = 0;
    pub const KIND: usize = SPLIT + 3;
    pub const MODE: usize = KIND + 7 * 7;
    pub const FROM_LUMA: usize = MODE + 3 * 16;
    pub const LUMA_SHARE: usize = FROM_LUMA + 2;
    /// Six families: three transform sizes, luma and chroma.
    pub const COUNT: usize = LUMA_SHARE + 2;
    pub const COUNT_REST: usize = COUNT + 6 * 8;
    pub const MAGNITUDE: usize = COUNT_REST + 6 * 12;
    pub const LAST: usize = MAGNITUDE + 6 * 6 * 10;
    pub const STRENGTH: usize = LAST + 6 * 6;
    pub const PIXEL: usize = STRENGTH + 3;
    pub const LITERAL: usize = PIXEL + 256;
    pub const RUN: usize = LITERAL + 14;
    pub const PIXEL_END: usize = RUN + 8;
    pub const SHARP: usize = PIXEL_END;
    pub const VECTOR: usize = SHARP + 3;
    pub const ALPHA_KIND: usize = VECTOR + 1;
    pub const ALPHA_MODE: usize = ALPHA_KIND + 5 * 5;
    /// Alpha has its own copy of the pixel contexts.
    pub const ALPHA_PIXEL: usize = ALPHA_MODE + 1;
    pub const ALL: usize = ALPHA_PIXEL + (PIXEL_END - PIXEL);
}

/// The two chroma planes of a block.
#[derive(Clone)]
pub struct Chroma {
    /// Derived from the block's luma, by the shares below, instead of from its edges.
    pub from_luma: bool,
    pub shares: [i8; 2],
    pub levels: [[i16; 256]; 2],
    pub counts: [usize; 2],
}

/// Everything that can be said about a 16x16 block.
#[derive(Clone)]
pub struct Block {
    pub kind: u8,
    /// Chroma is coded at full resolution.
    pub sharp: bool,
    pub vector: Vector,
    pub modes: [u8; 4],
    pub levels: [i16; 256],
    pub counts: [usize; 4],
    pub chroma: Chroma,
    pub pixels: [u32; 256],
}

/// A 16x16 block's alpha.
#[derive(Clone)]
pub struct AlphaBlock {
    pub kind: u8,
    pub values: [u32; 256],
    pub mode: u8,
    pub levels: [i16; 256],
    pub count: usize,
}

/// Everything that can be said about a 32x32 superblock.
#[derive(Clone)]
pub struct Superblock {
    pub alpha: [AlphaBlock; 4],
    pub strength: u8,
    /// One 32x32 transform, instead of four blocks.
    pub whole: bool,
    pub blocks: [Block; 4],
    pub mode: u8,
    pub levels: [i16; 1024],
    pub count: usize,
    pub chroma: Chroma,
}

impl Chroma {
    const NONE: Self = Self {
        from_luma: false,
        shares: [0; 2],
        levels: [[0; 256]; 2],
        counts: [0; 2],
    };
}

impl Block {
    pub const NONE: Self = Self {
        kind: TRANSFORM_16,
        sharp: false,
        vector: [0; 2],
        modes: [0; 4],
        levels: [0; 256],
        counts: [0; 4],
        chroma: Chroma::NONE,
        pixels: [0; 256],
    };
}

impl AlphaBlock {
    const NONE: Self = Self {
        kind: OPAQUE,
        values: [255; 256],
        mode: 0,
        levels: [0; 256],
        count: 0,
    };
}

impl Superblock {
    pub const NONE: Self = Self {
        alpha: [const { AlphaBlock::NONE }; 4],
        strength: MIDDLE_STRENGTH,
        whole: false,
        blocks: [const { Block::NONE }; 4],
        mode: 0,
        levels: [0; 1024],
        count: 0,
        chroma: Chroma::NONE,
    };
}

/// A coefficient count's symbol: zero, or one more than its bit length less one.
#[inline(always)]
pub fn count_symbol(count: usize) -> usize {
    if count == 0 {
        0
    } else {
        1 + count.ilog2() as usize
    }
}

/// A block's count as its neighbours' contexts see it, scaled to its area.
pub fn energy(count: usize, size: usize) -> u8 {
    if count == 0 {
        return 0;
    }
    (1 + count.div_ceil(1 << (2 * size)).ilog2()).min(6) as u8
}

/// The magnitude context: how large the five already coded neighbours towards higher
/// frequencies are together.
#[inline(always)]
pub fn magnitude_context(magnitudes: &[u8; 34 * 35], at: usize, width: usize) -> usize {
    const CLASS: [u8; 76] = {
        let small = [0, 1, 2, 3, 4, 5, 5, 6, 6, 6, 7, 7, 7, 7];
        let mut out = [9; 76];
        let mut i = 0;
        while i < 22 {
            out[i] = if i < small.len() { small[i] } else { 8 };
            i += 1;
        }
        out
    };
    // At most 15 each, so five fit a byte.
    let near = &magnitudes[at..][..2 * width + 1];
    let sum = near[1] + near[2] + near[width] + near[width + 1] + near[2 * width];
    usize::from(CLASS[usize::from(sum).min(75)])
}

/// Codes a block's quantized coefficients from the highest down, and returns how many
/// places of the order they fill.
#[inline(never)]
pub fn code_levels<C: Coder>(
    coder: &mut C,
    magnitudes: &mut [u8; 34 * 35],
    size: usize,
    is_chroma: bool,
    energy: usize,
    levels: &mut [i16],
    count: usize,
) -> usize {
    let family = size * 2 + usize::from(is_chroma);
    let symbol = coder.symbol(contexts::COUNT + family * 8 + energy, count_symbol(count));
    if symbol == 0 {
        return 0;
    }
    let length = symbol as u32 - 1;
    let mut rest = count as u32 & ((1 << length) - 1);
    if length > 0 {
        let context = contexts::COUNT_REST + family * 12 + symbol.min(11);
        let high = coder.symbol(context, (rest >> (length - 1)) as usize) as u32 & 1;
        let low = coder.raw(rest & ((1 << (length - 1)) - 1), length - 1);
        rest = high << (length - 1) | low;
    }
    let count = ((1 << length | rest) as usize).min(64 << (2 * size));
    let tables = coefficients(size, 0);
    let width = (8 << size) + 2;
    let last = usize::from(tables.padded[count - 1]);
    let diagonal = (last / width + last % width + 1).min(width - 2);
    magnitudes[..(diagonal + 2) * width].fill(0);
    let levels = &mut levels[..64 << (2 * size)];
    let order = tables.scan[..count].iter().zip(&tables.padded[..count]);
    let mut is_last = true;
    for (index, padded) in order.rev() {
        let (index, padded) = (usize::from(*index), usize::from(*padded));
        let class = family * 6 + usize::from(tables.class[index]);
        // The last coefficient is never zero.
        let least = u32::from(is_last);
        let context = if is_last {
            contexts::LAST + class
        } else {
            contexts::MAGNITUDE + class * 10 + magnitude_context(magnitudes, padded, width)
        };
        is_last = false;
        let value = u32::from(levels[index].unsigned_abs()).wrapping_sub(least);
        let mut magnitude = coder.symbol(context, value.min(15) as usize) as u32;
        if magnitude == 15 {
            magnitude += coder.unbounded(value.wrapping_sub(15));
        }
        magnitude += least;
        magnitudes[padded] = magnitude.min(15) as u8;
        let mut level = magnitude as i32;
        if magnitude > 0 && coder.raw(u32::from(levels[index] < 0), 1) == 1 {
            level = -level;
        }
        if C::READS {
            levels[index] = level as i16;
        }
    }
    count
}

fn code_luma<const N: usize, C: Coder>(
    state: &mut State,
    coder: &mut C,
    x: usize,
    y: usize,
    mode: &mut u8,
    levels: &mut [i16],
    count: &mut usize,
) where
    Transform: Side<N>,
{
    let size = Transform::SIZE;
    let context = contexts::MODE + size * 16 + state.mode_context(x, y);
    *mode = coder.symbol(context, usize::from(*mode)).min(MODES - 1) as u8;
    let energy_context = state.energy_context(LUMA, x, y);
    *count = code_levels(
        coder,
        &mut state.magnitudes,
        size,
        false,
        energy_context,
        levels,
        *count,
    );
    if C::REBUILDS {
        let mut prediction = [[0; N]; N];
        predict(*mode, &edges::<N>(state, LUMA, x, y), &mut prediction);
        let tables = coefficients(size, usize::from(state.strength));
        rebuild(
            state,
            LUMA,
            x,
            y,
            &prediction,
            levels,
            *count,
            tables,
            basis::<N>(*mode),
        );
    }
    state.set_mode(x, y, N, *mode);
    state.set_energy(LUMA, x, y, N, energy(*count, size));
}

/// Where a chroma block's prediction comes from.
#[derive(Clone, Copy)]
pub enum Reference {
    /// The luma's mode, or the luma itself.
    Luma(u8),
    Copy(Vector),
}

/// Codes the chroma of a block at `(x, y)` in luma samples. `SHARP` chroma has the
/// luma's resolution, and the half-resolution planes follow from it.
pub fn code_chroma<const N: usize, const SHARP: bool, C: Coder>(
    state: &mut State,
    coder: &mut C,
    x: usize,
    y: usize,
    reference: Reference,
    chroma: &mut Chroma,
) where
    Transform: Side<N>,
{
    let size = Transform::SIZE;
    let (scale, first) = if SHARP {
        (1, FULL_CHROMA)
    } else {
        (2, HALF_CHROMA)
    };
    chroma.from_luma = matches!(reference, Reference::Luma(_))
        && coder.symbol(contexts::FROM_LUMA + size, usize::from(chroma.from_luma)) & 1 == 1;
    let mut shape = [[0; N]; N];
    if C::REBUILDS {
        if SHARP {
            state.need_chroma_edges(x, y);
        }
        if chroma.from_luma {
            luma_shape::<N, SHARP>(state, x, y, &mut shape);
        }
    }
    for channel in 0..2 {
        if chroma.from_luma {
            let symbol = (chroma.shares[channel] + 8) as usize;
            chroma.shares[channel] = coder.symbol(contexts::LUMA_SHARE + channel, symbol) as i8 - 8;
        }
        let energy_context = state.energy_context(channel + 1, x, y);
        chroma.counts[channel] = code_levels(
            coder,
            &mut state.magnitudes,
            size,
            true,
            energy_context,
            &mut chroma.levels[channel],
            chroma.counts[channel],
        );
        if C::REBUILDS {
            let (plane, x, y) = (first + channel, x / scale, y / scale);
            let mut prediction = [[0; N]; N];
            match reference {
                Reference::Luma(mode) => {
                    let mode = if chroma.from_luma { 0 } else { mode };
                    predict(mode, &edges::<N>(state, plane, x, y), &mut prediction);
                    if chroma.from_luma {
                        add_luma_shape(&mut prediction, &shape, chroma.shares[channel]);
                    }
                }
                Reference::Copy(vector) => copy_chroma::<N, SHARP>(
                    state,
                    channel,
                    x * scale,
                    y * scale,
                    vector,
                    &mut prediction,
                ),
            }
            let tables = coefficients(size, usize::from(state.strength));
            rebuild(
                state,
                plane,
                x,
                y,
                &prediction,
                &chroma.levels[channel],
                chroma.counts[channel],
                tables,
                Basis::COSINE,
            );
        }
        let energy = energy(chroma.counts[channel], size);
        state.set_energy(channel + 1, x, y, N * scale, energy);
    }
    if SHARP && C::REBUILDS {
        state.halve_chroma(x, y);
    }
}

/// A copy's vector: one of the last four, or its two parts.
fn code_vector<C: Coder>(state: &mut State, coder: &mut C, vector: &mut Vector) {
    let known = if C::READS {
        None
    } else {
        state.vectors.iter().position(|recent| recent == vector)
    };
    let known = coder.symbol(contexts::VECTOR, known.unwrap_or(4));
    if let Some(recent) = state.vectors.get(known) {
        *vector = *recent;
    } else {
        let left = coder.raw((vector[0] + 255) as u32 & 511, 9) as i16 - 255;
        *vector = [left, coder.raw(vector[1] as u32 & 511, 9) as i16];
    }
    state.vectors.copy_within(0..known.min(3), 1);
    state.vectors[0] = *vector;
}

/// Stores a pixel-coded block and what the other planes need of it.
fn store_pixels(state: &mut State, x: usize, y: usize, window: &crate::history::Window) {
    let mut samples = [[[0i16; 16]; 16]; 3];
    for row in 0..16 {
        let colours: &[u32; 16] = window[row + 2][2..].first_chunk().expect("a window row");
        for (i, colour) in colours.iter().enumerate() {
            let [luma, blue, red] = colour::from_rgb(*colour);
            samples[0][row][i] = luma as i16;
            samples[1][row][i] = blue as i16;
            samples[2][row][i] = red as i16;
        }
        let at = (y + row) * STRIDE + x;
        state.rgb[at..at + 16].copy_from_slice(colours);
        for (plane, samples) in [LUMA, FULL_CHROMA, FULL_CHROMA + 1]
            .into_iter()
            .zip(&samples)
        {
            state.planes[plane][at..at + 16].copy_from_slice(&samples[row]);
        }
    }
    state.halve_chroma(x, y);
}

/// The colour a flat block takes: the finished pixel beside it.
pub fn flat_colour(state: &mut State, x: usize, y: usize) -> u32 {
    state.need_rgb_edges(x, y);
    if x > 0 {
        state.rgb[y * STRIDE + x - 1]
    } else if y > 0 {
        state.rgb[(y - 1) * STRIDE + x]
    } else {
        state.colours.recent[0]
    }
}

fn fill_flat(state: &mut State, x: usize, y: usize) {
    let colour = flat_colour(state, x, y);
    let samples = colour::from_rgb(colour).map(|sample| sample as i16);
    for row in y..y + 16 {
        let at = row * STRIDE + x;
        state.rgb[at..at + 16].fill(colour);
        for (plane, sample) in [LUMA, FULL_CHROMA, FULL_CHROMA + 1]
            .into_iter()
            .zip(samples)
        {
            state.planes[plane][at..at + 16].fill(sample);
        }
    }
    for row in y / 2..y / 2 + 8 {
        let at = row * HALF_STRIDE + x / 2;
        for channel in 0..2 {
            state.planes[HALF_CHROMA + channel][at..at + 8].fill(samples[channel + 1]);
        }
    }
    state.set_mode(x, y, 16, NO_MODE);
    for plane in 0..3 {
        state.set_energy(plane, x, y, 16, 0);
    }
}

/// A block nobody can see: nothing is coded, and its neighbours get a flat colour to
/// predict from.
pub fn skip_block(state: &mut State, x: usize, y: usize) {
    fill_flat(state, x, y);
    state.sharp[block(x, y)] = false;
    state.finish_block(x, y, FLAT);
}

pub fn code_block<C: Coder>(
    state: &mut State,
    coder: &mut C,
    x: usize,
    y: usize,
    chosen: &mut Block,
) {
    let at = block(x, y);
    if state.has_alpha && state.alpha_kinds[at] == CLEAR {
        return skip_block(state, x, y);
    }
    let context = contexts::KIND + state.kind_context(x, y);
    chosen.kind = coder.symbol(context, usize::from(chosen.kind)).min(4) as u8;
    let exact = chosen.kind == PIXELS || chosen.kind == FLAT;
    let context = contexts::SHARP + state.sharp_context(x, y);
    chosen.sharp = !exact && coder.symbol(context, usize::from(chosen.sharp)) == 1;
    let mut reference = None;
    match chosen.kind {
        TRANSFORM_16 => {
            let [mode, ..] = &mut chosen.modes;
            let [count, ..] = &mut chosen.counts;
            code_luma::<16, C>(state, coder, x, y, mode, &mut chosen.levels, count);
            reference = Some(Reference::Luma(chosen.modes[0]));
        }
        TRANSFORM_8 => {
            for part in 0..4 {
                let (x, y) = (x + (part & 1) * 8, y + (part >> 1) * 8);
                code_luma::<8, C>(
                    state,
                    coder,
                    x,
                    y,
                    &mut chosen.modes[part],
                    &mut chosen.levels[part * 64..][..64],
                    &mut chosen.counts[part],
                );
                state.mark(x, y, 8, true);
            }
            state.mark(x, y, 16, false);
            reference = Some(Reference::Luma(chosen.modes[0]));
        }
        COPY => {
            code_vector(state, coder, &mut chosen.vector);
            if C::READS && !state.can_copy(x, y, chosen.vector) {
                // The block itself is readable memory; what it holds is never shown.
                state.damaged = true;
                chosen.vector = [0; 2];
            }
            let energy_context = state.energy_context(LUMA, x, y);
            chosen.counts[0] = code_levels(
                coder,
                &mut state.magnitudes,
                1,
                false,
                energy_context,
                &mut chosen.levels,
                chosen.counts[0],
            );
            if C::REBUILDS {
                let mut prediction = [[0; 16]; 16];
                copy_luma(state, x, y, chosen.vector, &mut prediction);
                let tables = coefficients(1, usize::from(state.strength));
                rebuild(
                    state,
                    LUMA,
                    x,
                    y,
                    &prediction,
                    &chosen.levels,
                    chosen.counts[0],
                    tables,
                    Basis::COSINE,
                );
            }
            state.set_mode(x, y, 16, NO_MODE);
            state.set_energy(LUMA, x, y, 16, energy(chosen.counts[0], 1));
            reference = Some(Reference::Copy(chosen.vector));
        }
        PIXELS => {
            let mut window = window::<false>(state, x, y);
            let alpha = mixed_alpha(state, x, y);
            code_pixels::<false, C>(
                &mut state.colours,
                coder,
                &mut window,
                &chosen.pixels,
                |i| alpha.as_ref().is_none_or(|alpha| alpha[i] > 0),
            );
            store_pixels(state, x, y, &window);
            state.set_mode(x, y, 16, NO_MODE);
            for plane in 0..3 {
                state.set_energy(plane, x, y, 16, 3);
            }
        }
        _ => fill_flat(state, x, y),
    }
    if let Some(reference) = reference {
        let chroma = &mut chosen.chroma;
        if chosen.sharp {
            code_chroma::<16, true, C>(state, coder, x, y, reference, chroma);
        } else {
            code_chroma::<8, false, C>(state, coder, x, y, reference, chroma);
        }
    }
    state.sharp[at] = chosen.sharp;
    state.finish_block(x, y, chosen.kind);
}

pub fn code_alpha<C: Coder>(
    state: &mut State,
    coder: &mut C,
    x: usize,
    y: usize,
    chosen: &mut AlphaBlock,
) {
    let context = contexts::ALPHA_KIND + state.alpha_context(x, y);
    chosen.kind = coder.symbol(context, usize::from(chosen.kind)).min(3) as u8;
    state.alpha_kinds[block(x, y)] = chosen.kind;
    match chosen.kind {
        CLEAR => chosen.values.fill(0),
        OPAQUE => chosen.values.fill(255),
        ALPHA_PIXELS => code_alpha_pixels(state, coder, x, y, &mut chosen.values),
        _ => {
            debug_assert_eq!(chosen.kind, ALPHA_TRANSFORM);
            let mode = coder.symbol(contexts::ALPHA_MODE, usize::from(chosen.mode));
            chosen.mode = mode.min(MODES - 1) as u8;
            chosen.count = code_levels(
                coder,
                &mut state.magnitudes,
                1,
                false,
                3,
                &mut chosen.levels,
                chosen.count,
            );
            if C::READS {
                rebuild_alpha(state, x, y, chosen);
            }
        }
    }
    for (row, values) in chosen.values.as_chunks::<16>().0.iter().enumerate() {
        let at = (y + row) * STRIDE + x;
        state.alpha[at..at + 16].copy_from_slice(values);
        for (sample, value) in state.planes[ALPHA][at..at + 16].iter_mut().zip(values) {
            *sample = *value as i16;
        }
    }
}

/// Works out the values of a transformed alpha block.
pub fn rebuild_alpha(state: &mut State, x: usize, y: usize, chosen: &mut AlphaBlock) {
    let mut prediction = [[0; 16]; 16];
    let edges = edges::<16>(state, ALPHA, x, y);
    predict(chosen.mode, &edges, &mut prediction);
    rebuild(
        state,
        ALPHA,
        x,
        y,
        &prediction,
        &chosen.levels,
        chosen.count,
        coefficients(1, ALPHA_STRENGTH),
        basis::<16>(chosen.mode),
    );
    for (row, values) in chosen.values.as_chunks_mut::<16>().0.iter_mut().enumerate() {
        let samples = &state.planes[ALPHA][(y + row) * STRIDE + x..][..16];
        for (value, sample) in values.iter_mut().zip(samples) {
            *value = *sample as u32;
        }
    }
}

pub fn code_superblock<C: Coder>(
    state: &mut State,
    coder: &mut C,
    x: usize,
    y: usize,
    chosen: &mut Superblock,
) {
    if state.has_alpha {
        let mut visible = false;
        for (i, x, y) in state.blocks(x, y) {
            code_alpha(state, coder, x, y, &mut chosen.alpha[i]);
            visible |= chosen.alpha[i].kind != CLEAR;
        }
        if !visible {
            for (_, x, y) in state.blocks(x, y) {
                skip_block(state, x, y);
            }
            return;
        }
    }
    let context = contexts::STRENGTH + state.strength_context();
    let strength = coder.symbol(context, usize::from(chosen.strength));
    chosen.strength = strength.min(STRENGTHS - 1) as u8;
    state.strength = chosen.strength;
    let context = contexts::SPLIT + state.whole_context(x, y);
    chosen.whole = state.fits_whole(x, y) && coder.symbol(context, usize::from(chosen.whole)) == 1;
    if !chosen.whole {
        for (i, x, y) in state.blocks(x, y) {
            code_block(state, coder, x, y, &mut chosen.blocks[i]);
        }
        return;
    }
    let (mode, levels) = (&mut chosen.mode, &mut chosen.levels);
    code_luma::<32, C>(state, coder, x, y, mode, levels, &mut chosen.count);
    let reference = Reference::Luma(chosen.mode);
    code_chroma::<16, false, C>(state, coder, x, y, reference, &mut chosen.chroma);
    for (_, x, y) in state.blocks(x, y) {
        state.sharp[block(x, y)] = false;
        state.finish_block(x, y, WHOLE);
    }
}
