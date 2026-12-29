//! Which way to code each block. Every way worth trying is tried against the samples the
//! decoder will have, and the one with the least error plus `lambda` times bits wins.
//!
//! The numbers here steer an encoder; a decoder never sees them. They were fitted to
//! SSIMULACRA 2 over the training tiles, against encoding time where a line says budget.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    clippy::too_many_lines,
    reason = "modes, strengths and places are below 2^9, and each way to code a block shares the state the others left"
)]

use super::quantize::{Block as Difference, Coding, forward, quantize, sum};
use super::source::{Source, unevenness};
use crate::colour::from_rgb;
use crate::entropy::{Model, Price, Rebuild, Replay, SYMBOLS};
use crate::history::{LITERAL, code_pixels, flat_ahead, guesses, literal_colour, look, window};
use crate::predict::{
    Edges, MODES, Samples, add_luma_shape, basis, copy_chroma, copy_luma, edges, luma_shape,
    predict, stride,
};
use crate::state::{
    ALPHA, ALPHA_PIXELS, ALPHA_TRANSFORM, CLEAR, COPY, FLAT, FULL_CHROMA, HALF_CHROMA, LUMA,
    OPAQUE, PIXELS, STRIDE, State, TRANSFORM_8, TRANSFORM_16, Vector, block,
};
use crate::syntax::{
    AlphaBlock, Block, Chroma, Reference, Superblock, code_alpha, code_block, code_chroma,
    contexts, energy, flat_colour, rebuild_alpha, skip_block,
};
use crate::tables::{
    ALPHA_STRENGTH, Basis, MIDDLE_STRENGTH, STRENGTHS, Side, Transform, coefficients, strength_base,
};

/// Squared error a bit has to save, in squared quantizer steps.
const LAMBDA: f32 = 0.10;
/// How much a squared chroma error counts against a luma one.
const CHROMA_WEIGHT: f32 = 0.8;
/// Error in pixel-coded blocks shows as a wrong pixel, not as noise.
const PIXEL_WEIGHT: f32 = 1.4;
/// Neighbouring errors of the same sign show as a shifted shade.
const SHIFT_WEIGHT: f32 = 3.0;
/// Budget: modes whose transform is worth computing after ranking by absolute difference.
const TRANSFORMED: usize = 3;
/// Budget: pixels that differ from both neighbours beyond which coding pixels never won
/// in a block of more than a few colours.
const NOVEL_LIMIT: u32 = 128;
/// Budget: bits at which pixel-coding a block of few colours ends the search, and how many
/// more a busier block may take.
const SETTLED_BITS: f32 = 200.0;
const SETTLED_BITS_PER_ACTIVITY: f32 = 16.0;
/// Budget: coefficients a 16x16 transform needs before anything finer is tried.
const DETAIL: usize = 3;
/// Budget: how uneven a block is before 8x8 transforms are tried.
const SPREAD: f32 = 2.0;
/// Budget: 8x8 transforms are not tried when 16x16 luma alone costs this much more than
/// coding pixels did.
const HOPELESS: f32 = 1.5;
/// Budget: the part of the predicted block's error a copy must stay under.
const COPY_PROMISE: f32 = 0.7;
/// Budget: bits at which a whole superblock is taken without trying four blocks.
const WHOLE_BITS: f32 = 40.0;
/// Budget: the part of the whole's cost at which the blocks so far foretell a loss.
const FORETOLD: f32 = 0.9;
/// Budget: places a copy may come from.
const SOURCES: usize = 20;
/// Budget: a quarter stops offering places once one matched this far down its chain.
const NEAR_STEPS: usize = 4;
/// Bits of a vector that is not one of the last four.
const VECTOR_BITS: f32 = 18.0;
/// The tolerance that lets no colour stand for another: below any error, so that two colours
/// with the same rounded luma and chroma differ too.
const EXACT: i32 = -1;

/// Holds a block's samples while another way to code it is tried in their place.
struct Kept<const N: usize> {
    luma: Samples<N>,
    half: [Samples<N>; 2],
    full: [Samples<N>; 2],
    sharp: bool,
}

impl<const N: usize> Kept<N> {
    const fn new() -> Self {
        Self {
            luma: [[0; N]; N],
            half: [[[0; N]; N]; 2],
            full: [[[0; N]; N]; 2],
            sharp: false,
        }
    }

    fn wipe(&mut self) {
        *self = Self::new();
    }

    /// Pairs each plane in use with its copy, its origin and its side.
    fn planes(
        &mut self,
        x: usize,
        y: usize,
    ) -> impl Iterator<Item = (usize, usize, usize, &mut Samples<N>)> {
        let full = if self.sharp { 2 } else { 0 };
        let luma = std::iter::once((LUMA, y * STRIDE + x, N, &mut self.luma));
        let half = self
            .half
            .iter_mut()
            .enumerate()
            .map(move |(channel, kept)| {
                let plane = HALF_CHROMA + channel;
                (plane, y / 2 * stride(plane) + x / 2, N / 2, kept)
            });
        let full = self.full.iter_mut().enumerate().take(full);
        let full =
            full.map(move |(channel, kept)| (FULL_CHROMA + channel, y * STRIDE + x, N, kept));
        luma.chain(half).chain(full)
    }

    fn save(&mut self, state: &State, x: usize, y: usize, sharp: bool) {
        self.sharp = sharp;
        for (plane, at, side, kept) in self.planes(x, y) {
            let rows = state.planes[plane][at..].chunks(stride(plane));
            for (kept, row) in kept[..side].iter_mut().zip(rows) {
                kept[..side].copy_from_slice(&row[..side]);
            }
        }
    }

    fn restore(&mut self, state: &mut State, x: usize, y: usize) {
        for (plane, at, side, kept) in self.planes(x, y) {
            let rows = state.planes[plane][at..].chunks_mut(stride(plane));
            for (kept, row) in kept[..side].iter().zip(rows) {
                row[..side].copy_from_slice(&kept[..side]);
            }
        }
    }
}

/// Room for the way currently being tried.
pub struct Spare {
    block: Block,
    chroma: Chroma,
}

impl Spare {
    pub const NONE: Self = Self {
        block: Block::NONE,
        chroma: Block::NONE.chroma,
    };
}

pub struct Chooser {
    pub source: Source,
    pub state: State,
    /// Probabilities as the object stands.
    pub model: Model,
    /// The same while a block is priced.
    trial: Model,
    /// Symbol costs, taken from the model once per row of superblocks.
    costs: Box<[[f32; SYMBOLS]; contexts::STRENGTH]>,
    /// Every luma prediction of the block being tried.
    predictions: Box<[i16; MODES * 1024]>,
    kept_block: Kept<16>,
    kept_whole: Kept<32>,
    /// `lambda` before a block's own masking.
    lambda: f32,
    /// The largest error a pixel-coded sample may have, or [`EXACT`].
    tolerance: i32,
}

fn difference<const N: usize>(
    source: &[i16],
    stride: usize,
    x: usize,
    y: usize,
    prediction: &Samples<N>,
    out: &mut Difference<N>,
) {
    let rows = source[y * stride + x..].chunks(stride);
    for ((out, row), prediction) in out.iter_mut().zip(rows).zip(prediction) {
        let row: &[i16; N] = row.first_chunk().expect("a block row");
        for i in 0..N {
            out[i] = f32::from(row[i] - prediction[i]);
        }
    }
}

fn absolute_difference<const N: usize>(
    source: &[i16],
    x: usize,
    y: usize,
    prediction: &Samples<N>,
) -> i32 {
    let mut sum = 0;
    for (row, prediction) in source[y * STRIDE + x..].chunks(STRIDE).zip(prediction) {
        let row: &[i16; N] = row.first_chunk().expect("a block row");
        let mut line = 0;
        for i in 0..N {
            line += (row[i] - prediction[i]).abs();
        }
        sum += i32::from(line);
    }
    sum
}

impl Chooser {
    pub const BYTES: usize = Source::BYTES
        + State::BYTES
        + 2 * Model::bytes(contexts::ALL)
        + contexts::STRENGTH * SYMBOLS * 4
        + MODES * 1024 * 2;

    pub fn new(start: &Model) -> Self {
        Self {
            source: Source::new(),
            state: State::new(),
            model: start.clone(),
            trial: start.clone(),
            costs: Box::new([[0.0; SYMBOLS]; contexts::STRENGTH]),
            predictions: Box::new([0; MODES * 1024]),
            kept_block: Kept::new(),
            kept_whole: Kept::new(),
            lambda: 0.0,
            tolerance: 0,
        }
    }

    /// Wipes every trace of the last tile.
    pub fn wipe(&mut self, start: &Model) {
        self.source.wipe(self.state.height);
        self.state.wipe();
        self.model.copy_from(start);
        self.trial.copy_from(start);
        self.costs.as_flattened_mut().fill(0.0);
        self.predictions.fill(0);
        self.kept_block.wipe();
        self.kept_whole.wipe();
    }

    #[cfg(test)]
    pub fn is_clear(&self) -> bool {
        fn is_clear<const N: usize>(kept: &Kept<N>) -> bool {
            let mut planes = [&kept.luma].into_iter().chain(&kept.half).chain(&kept.full);
            planes.all(|plane| plane.as_flattened().iter().all(|sample| *sample == 0))
        }
        self.source.is_clear()
            && self.state.is_clear()
            && self.costs.as_flattened().iter().all(|cost| *cost == 0.0)
            && self.predictions.iter().all(|sample| *sample == 0)
            && is_clear(&self.kept_block)
            && is_clear(&self.kept_whole)
    }

    pub fn refresh_costs(&mut self) {
        for (context, costs) in self.costs.iter_mut().enumerate() {
            *costs = self.model.all_bits(context);
        }
    }

    /// `lambda` for an area, raised where its own detail hides error.
    fn masked_lambda(&self, blocks: &[usize]) -> f32 {
        let sum: f32 = blocks.iter().map(|at| self.source.facts[*at].masking).sum();
        self.lambda * (sum / blocks.len() as f32).clamp(0.25, 6.0)
    }

    fn step(&self, size: usize) -> f32 {
        f32::from(coefficients(size, usize::from(self.state.strength)).steps[1]) / 16.0
    }

    /// Tries every luma prediction and rebuilds the best. Returns its cost, and the
    /// squared error the prediction alone leaves.
    fn luma<const N: usize>(
        &mut self,
        x: usize,
        y: usize,
        lambda: f32,
        mode: &mut u8,
        levels: &mut [i16],
        count: &mut usize,
    ) -> (f32, f32)
    where
        Transform: Side<N>,
    {
        let size = Transform::SIZE;
        let strength = usize::from(self.state.strength);
        let step = self.step(size);
        let context = contexts::MODE + size * 16 + self.state.mode_context(x, y);
        let edges = edges::<N>(&self.state, LUMA, x, y);
        let predictions = self.predictions.as_chunks_mut::<N>().0;
        let predictions = &mut predictions.as_chunks_mut::<N>().0[..MODES];
        let mut ranked = [(0.0, 0); MODES];
        for (candidate, prediction) in predictions.iter_mut().enumerate() {
            predict(candidate as u8, &edges, prediction);
            let error = absolute_difference(&self.source.luma, x, y, prediction);
            let bits = self.model.bits(context, candidate);
            ranked[candidate] = (error as f32 + step * bits, candidate);
        }
        ranked.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
        let mut least = f32::INFINITY;
        let mut chosen = [[0.0; N]; N];
        let mut tried = [[0.0; N]; N];
        let mut room = [[0.0; N]; N];
        for (_, candidate) in ranked[..TRANSFORMED].iter().copied() {
            let prediction = &predictions[candidate];
            difference(&self.source.luma, STRIDE, x, y, prediction, &mut tried);
            forward(&mut tried, &mut room, basis::<N>(candidate as u8));
            let bits = self.model.bits(context, candidate);
            let estimate = sum(&tried, f32::abs) + 2.0 * step * bits;
            if estimate < least {
                (least, *mode) = (estimate, candidate as u8);
                std::mem::swap(&mut chosen, &mut tried);
            }
        }
        let coding = Coding {
            costs: &self.costs[..],
            is_chroma: false,
            energy: self.state.energy_context(LUMA, x, y),
            strength,
            lambda,
        };
        let cost = quantize(&coding, &mut self.state.magnitudes, &chosen, levels, count);
        let cost = cost + lambda * self.model.bits(context, usize::from(*mode));
        crate::transform::rebuild(
            &mut self.state,
            LUMA,
            x,
            y,
            &predictions[usize::from(*mode)],
            levels,
            *count,
            coefficients(size, strength),
            basis::<N>(*mode),
        );
        self.state.set_mode(x, y, N, *mode);
        self.state.set_energy(LUMA, x, y, N, energy(*count, size));
        (cost, sum(&chosen, |value| value * value))
    }

    /// Tries every chroma prediction the block allows and rebuilds the best. Returns its
    /// cost in luma error.
    fn chroma<const N: usize, const SHARP: bool>(
        &mut self,
        x: usize,
        y: usize,
        reference: Reference,
        lambda: f32,
        chosen: &mut Chroma,
    ) -> f32
    where
        Transform: Side<N>,
    {
        let size = Transform::SIZE;
        let strength = usize::from(self.state.strength);
        let (weight, scale, first) = if SHARP {
            (CHROMA_WEIGHT, 1, FULL_CHROMA)
        } else {
            // One half-resolution sample stands for four pixels.
            (4.0 * CHROMA_WEIGHT, 2, HALF_CHROMA)
        };
        let lambda = lambda / weight;
        let step = self.step(size);
        let (luma_x, luma_y, x, y) = (x, y, x / scale, y / scale);
        let mut shape = [[0; N]; N];
        if SHARP {
            self.state.need_chroma_edges(luma_x, luma_y);
        }
        let ways = if matches!(reference, Reference::Luma(_)) {
            luma_shape::<N, SHARP>(&self.state, luma_x, luma_y, &mut shape);
            2
        } else {
            1
        };
        let shape_energy: f32 = shape
            .as_flattened()
            .iter()
            .map(|value| f32::from(*value) * f32::from(*value))
            .sum();
        // By way (from the edges or a copy; from luma), then by channel.
        let mut predictions = [[[[0; N]; N]; 2]; 2];
        let mut blocks = [[[[0.0; N]; N]; 2]; 2];
        let mut room = [[0.0; N]; N];
        let mut sizes = [0.0; 2];
        let mut costs = [0.0; 2];
        if ways == 2 {
            for (from_luma, cost) in costs.iter_mut().enumerate() {
                *cost = lambda * self.model.bits(contexts::FROM_LUMA + size, from_luma);
            }
        }
        let stride = stride(first);
        for channel in 0..2 {
            match reference {
                Reference::Luma(mode) => {
                    let edges = edges::<N>(&self.state, first + channel, x, y);
                    predict(mode, &edges, &mut predictions[0][channel]);
                    let flat = &mut predictions[1][channel];
                    predict(0, &edges, flat);
                    let plane = self.source.chroma::<SHARP>(channel);
                    let left = &mut blocks[1][channel];
                    difference(plane, stride, x, y, flat, left);
                    // The least-squares share of the luma's shape, in eighths.
                    let mut product = 0.0;
                    for (shape, left) in shape.iter().zip(left) {
                        for i in 0..N {
                            product += f32::from(shape[i]) * left[i];
                        }
                    }
                    let share = (product / (shape_energy + 1.0) * 8.0)
                        .round()
                        .clamp(-8.0, 7.0);
                    let share = share as i8;
                    chosen.shares[channel] = share;
                    add_luma_shape(flat, &shape, share);
                    let context = contexts::LUMA_SHARE + channel;
                    costs[1] += lambda * self.model.bits(context, (share + 8) as usize);
                }
                Reference::Copy(vector) => copy_chroma::<N, SHARP>(
                    &mut self.state,
                    channel,
                    luma_x,
                    luma_y,
                    vector,
                    &mut predictions[0][channel],
                ),
            }
            let plane = self.source.chroma::<SHARP>(channel);
            for way in 0..ways {
                let prediction = &predictions[way][channel];
                let block = &mut blocks[way][channel];
                difference(plane, stride, x, y, prediction, block);
                forward(block, &mut room, Basis::COSINE);
                sizes[way] += sum(block, f32::abs);
            }
        }
        let estimate = |way: usize| sizes[way] + 2.0 * step * costs[way] / lambda;
        let way = usize::from(ways == 2 && estimate(1) < estimate(0));
        chosen.from_luma = way == 1;
        let mut cost = costs[way];
        for channel in 0..2 {
            let (levels, count) = (&mut chosen.levels[channel], &mut chosen.counts[channel]);
            let coding = Coding {
                costs: &self.costs[..],
                is_chroma: true,
                energy: self.state.energy_context(channel + 1, luma_x, luma_y),
                strength,
                lambda,
            };
            let block = &blocks[way][channel];
            cost += quantize(&coding, &mut self.state.magnitudes, block, levels, count);
            crate::transform::rebuild(
                &mut self.state,
                first + channel,
                x,
                y,
                &predictions[way][channel],
                levels,
                *count,
                coefficients(size, strength),
                Basis::COSINE,
            );
        }
        cost * weight
    }

    /// Codes a 16x16 block's chroma at half resolution, at full, or whichever is better.
    fn block_chroma(
        &mut self,
        x: usize,
        y: usize,
        reference: Reference,
        lambda: f32,
        chosen: &mut Block,
        spare: &mut Chroma,
    ) -> f32 {
        let loss = self.source.facts[block(x, y)].chroma_loss * CHROMA_WEIGHT;
        let context = contexts::SHARP + self.state.sharp_context(x, y);
        let said = [0, 1].map(|sharp| lambda * self.model.bits(context, sharp));
        let half = if loss > lambda * 30.0 {
            f32::INFINITY
        } else {
            let cost = self.chroma::<8, false>(x, y, reference, lambda, &mut chosen.chroma) + loss;
            chosen.sharp = false;
            if loss < lambda * 6.0 {
                return cost + said[0];
            }
            std::mem::swap(&mut chosen.chroma, spare);
            cost + said[0]
        };
        let full = self.chroma::<16, true>(x, y, reference, lambda, &mut chosen.chroma) + said[1];
        if full < half {
            chosen.sharp = true;
            self.state.halve_chroma(x, y);
            return full;
        }
        std::mem::swap(&mut chosen.chroma, spare);
        let chroma = &mut chosen.chroma;
        code_chroma::<8, false, _>(&mut self.state, &mut Rebuild, x, y, reference, chroma);
        half
    }

    /// Places a copy could come from: the last vectors, and wherever a quarter of the
    /// block has been seen before.
    fn sources(&self, x: usize, y: usize) -> ([Vector; SOURCES], usize) {
        let mut found = [[0; 2]; SOURCES];
        let mut count = 0;
        for vector in self.state.vectors {
            if self.state.can_copy(x, y, vector) {
                found[count] = vector;
                count += 1;
            }
        }
        for quarter in 0..4 {
            let at = (y + quarter / 2 * 8) * STRIDE + x + quarter % 2 * 8;
            for (step, other) in self.source.alike(at) {
                let left = (at % STRIDE) as i16 - (other % STRIDE) as i16;
                let vector = [left, (at / STRIDE - other / STRIDE) as i16];
                if count == SOURCES {
                    return (found, count);
                }
                if self.state.can_copy(x, y, vector) && !found[..count].contains(&vector) {
                    found[count] = vector;
                    count += 1;
                    if step >= NEAR_STEPS {
                        break;
                    }
                }
            }
        }
        (found, count)
    }

    fn vector_bits(&self, vector: Vector) -> f32 {
        let recent = self
            .state
            .vectors
            .iter()
            .position(|recent| *recent == vector);
        let spelled = if recent.is_some() { 0.0 } else { VECTOR_BITS };
        self.model.bits(contexts::VECTOR, recent.unwrap_or(4)) + spelled
    }

    /// Tries copying the block. `predicted` is the squared error prediction left.
    fn copy(
        &mut self,
        x: usize,
        y: usize,
        lambda: f32,
        limit: f32,
        predicted: f32,
        chosen: &mut Block,
        spare: &mut Chroma,
    ) -> f32 {
        let (sources, count) = self.sources(x, y);
        let mut prediction = [[0; 16]; 16];
        let mut least = f32::INFINITY;
        for vector in &sources[..count] {
            copy_luma(&self.state, x, y, *vector, &mut prediction);
            let mut error = 0;
            let rows = self.source.luma[y * STRIDE + x..].chunks(STRIDE);
            for (row, prediction) in rows.zip(&prediction) {
                let row: &[i16; 16] = row.first_chunk().expect("a block row");
                for i in 0..16 {
                    let left = i32::from(row[i] - prediction[i]);
                    error += left * left;
                }
            }
            let cost = error as f32 + lambda * self.vector_bits(*vector);
            if cost < least {
                (least, chosen.vector) = (cost, *vector);
            }
        }
        // A copy that is not clearly closer than prediction rarely wins once coded.
        if least > COPY_PROMISE * predicted || count == 0 {
            return f32::INFINITY;
        }
        let vector = chosen.vector;
        copy_luma(&self.state, x, y, vector, &mut prediction);
        let mut block = [[0.0; 16]; 16];
        let mut room = [[0.0; 16]; 16];
        difference(&self.source.luma, STRIDE, x, y, &prediction, &mut block);
        forward(&mut block, &mut room, Basis::COSINE);
        let strength = usize::from(self.state.strength);
        let coding = Coding {
            costs: &self.costs[..],
            is_chroma: false,
            energy: self.state.energy_context(LUMA, x, y),
            strength,
            lambda,
        };
        let (levels, count) = (&mut chosen.levels, &mut chosen.counts[0]);
        let cost = quantize(&coding, &mut self.state.magnitudes, &block, levels, count)
            + lambda * self.vector_bits(vector);
        if cost > limit {
            return cost;
        }
        crate::transform::rebuild(
            &mut self.state,
            LUMA,
            x,
            y,
            &prediction,
            levels,
            *count,
            coefficients(1, strength),
            Basis::COSINE,
        );
        cost + self.block_chroma(x, y, Reference::Copy(vector), lambda, chosen, spare)
    }

    /// The weighted error of showing `colour` at position `at`, infinite past the
    /// tolerance.
    #[inline(always)]
    fn colour_error(&self, at: usize, colour: u32) -> f32 {
        let [luma, blue, red] = from_rgb(colour);
        let luma = i32::from(self.source.luma[at]) - luma;
        let blue = i32::from(self.source.full[0][at]) - blue;
        let red = i32::from(self.source.full[1][at]) - red;
        if luma.abs().max(blue.abs()).max(red.abs()) > self.tolerance {
            return f32::INFINITY;
        }
        let error = (luma * luma) as f32 + CHROMA_WEIGHT * (blue * blue + red * red) as f32;
        if self.state.has_alpha {
            let alpha = self.state.alpha[at];
            error * (alpha * alpha) as f32 / (255.0 * 255.0)
        } else {
            error
        }
    }

    /// Tries coding the block pixel by pixel, taking a guess in place of the exact colour
    /// where that is worth the error. Gives up past `limit`.
    fn pixels(
        &mut self,
        x: usize,
        y: usize,
        lambda: f32,
        limit: f32,
        chosen: &mut [u32; 256],
    ) -> f32 {
        let mark = self.state.colours.mark();
        self.trial
            .copy_range(&self.model, contexts::PIXEL..contexts::PIXEL_END);
        let mut window = window::<false>(&mut self.state, x, y);
        let cost = self.price_pixels(&mut window, x, y, lambda, limit, chosen);
        self.state.colours.roll_back(&mark);
        cost
    }

    fn price_pixels(
        &mut self,
        window: &mut crate::history::Window,
        x: usize,
        y: usize,
        lambda: f32,
        limit: f32,
        chosen: &mut [u32; 256],
    ) -> f32 {
        let is_mixed = self.state.has_alpha && self.state.alpha_kinds[block(x, y)] >= ALPHA_PIXELS;
        let origin = y * STRIDE + x;
        // Luma errors so far, with a row above and a column to the left.
        let mut errors = [[0; 17]; 17];
        let mut cost = 0.0;
        let mut refused = false;
        for row in 0..16 {
            let mut column = 0;
            while column < 16 {
                let at = origin + row * STRIDE + column;
                let place = row * 16 + column;
                let left = window[row + 2][column + 1];
                if is_mixed && self.state.alpha[at] == 0 {
                    window[row + 2][column + 2] = left;
                    chosen[place] = left;
                    column += 1;
                    continue;
                }
                if !refused && let Some((length, context)) = flat_ahead(window, column, row) {
                    let mut error = 0.0;
                    let left_luma = from_rgb(left)[0];
                    for i in 0..length {
                        let at = at + i;
                        let hidden = is_mixed && self.state.alpha[at] == 0;
                        let mut shift = 0;
                        if self.source.rgb[at] != left && !hidden {
                            shift = i32::from(self.source.luma[at]) - left_luma;
                            let near = errors[row][column + i + 1] + errors[row + 1][column + i];
                            error += self.colour_error(at, left) * PIXEL_WEIGHT
                                + SHIFT_WEIGHT * (shift * near).max(0) as f32;
                        }
                        errors[row + 1][column + i + 1] = shift;
                    }
                    let taken = error <= lambda * 2.0;
                    let context = contexts::RUN + context;
                    cost += lambda * self.trial.bits(context, usize::from(taken));
                    self.trial.adapt(context, usize::from(taken));
                    if taken {
                        cost += error;
                        window[row + 2][column + 2..][..length].fill(left);
                        chosen[place..place + length].fill(left);
                        column += length;
                        continue;
                    }
                    refused = true;
                }
                let look = look(&self.state.colours, window, column, row);
                let exact = self.source.rgb[at];
                let luma = i32::from(self.source.luma[at]);
                let near = errors[row][column + 1] + errors[row + 1][column];
                let context = contexts::PIXEL + look.context;
                let (mut least, mut symbol, mut colour) = (f32::INFINITY, LITERAL, exact);
                guesses(&self.state.colours, &look, |guess, offered| {
                    let error = if offered == exact {
                        0.0
                    } else if guess < 6 {
                        let shift = ((luma - from_rgb(offered)[0]) * near).max(0) as f32;
                        self.colour_error(at, offered) * PIXEL_WEIGHT + SHIFT_WEIGHT * shift
                    } else {
                        // Recent colours are near misses only by chance.
                        f32::INFINITY
                    };
                    let offer = lambda * self.trial.bits(context, guess) + error;
                    if offer < least {
                        (least, symbol, colour) = (offer, guess, offered);
                    }
                    offered == exact
                });
                if colour != exact || symbol == LITERAL {
                    let said = lambda * self.trial.bits(context, LITERAL);
                    if said + 2.0 * lambda < least {
                        let before = self
                            .trial
                            .snapshot::<{ contexts::RUN - contexts::LITERAL }>(contexts::LITERAL);
                        let mut price = Price {
                            model: &mut self.trial,
                            bits: 0.0,
                        };
                        literal_colour(&mut price, &look, exact);
                        let offer = said + lambda * price.bits;
                        if offer < least {
                            (least, symbol, colour) = (offer, LITERAL, exact);
                        } else {
                            self.trial.restore(contexts::LITERAL, &before);
                        }
                    }
                }
                errors[row + 1][column + 1] = luma - from_rgb(colour)[0];
                self.trial.adapt(context, symbol);
                cost += least;
                if colour != left {
                    self.state.colours.use_value(colour);
                    refused = false;
                }
                self.state.colours.learn(&look, colour);
                window[row + 2][column + 2] = colour;
                chosen[place] = colour;
                column += 1;
                if cost > limit {
                    return f32::INFINITY;
                }
            }
            window[row + 2][18] = window[row + 2][17];
        }
        cost
    }

    /// Picks a block's coding into `chosen` and returns its cost in bits.
    fn block(&mut self, x: usize, y: usize, chosen: &mut Block, spare: &mut Spare) -> f32 {
        let at = block(x, y);
        let facts = self.source.facts[at];
        let lambda = self.masked_lambda(&[at]);
        let context = contexts::KIND + self.state.kind_context(x, y);
        let said =
            |chooser: &Self, kind: u8| lambda * chooser.model.bits(context, usize::from(kind));

        let colour = flat_colour(&mut self.state, x, y);
        let mut error = 0.0;
        'rows: for row in y..y + 16 {
            for at in row * STRIDE + x..row * STRIDE + x + 16 {
                let visible = !self.state.has_alpha || self.state.alpha[at] > 0;
                if self.source.rgb[at] != colour && visible {
                    error += self.colour_error(at, colour);
                    if error == f32::INFINITY {
                        break 'rows;
                    }
                }
            }
        }
        chosen.kind = FLAT;
        let mut best = error + said(self, FLAT);
        if error == 0.0 {
            return best / lambda;
        }
        let Spare {
            block: tried,
            chroma: spare,
        } = spare;
        let try_pixels =
            |chooser: &mut Self, best: &mut f32, tried: &mut Block, chosen: &mut Block| {
                let cost =
                    said(chooser, PIXELS) + chooser.pixels(x, y, lambda, *best, &mut tried.pixels);
                if cost < *best {
                    *best = cost;
                    tried.kind = PIXELS;
                    std::mem::swap(chosen, tried);
                }
            };
        let is_exact = self.tolerance == EXACT;
        if facts.few_colours || is_exact {
            try_pixels(self, &mut best, tried, chosen);
        }
        // A block that pixels code this cheaply is not worth transforming.
        let settled = lambda * (SETTLED_BITS + SETTLED_BITS_PER_ACTIVITY * facts.activity);
        if !is_exact && !(facts.few_colours && best < settled) {
            tried.kind = TRANSFORM_16;
            let (cost, predicted) = {
                let ([mode, ..], [count, ..]) = (&mut tried.modes, &mut tried.counts);
                self.luma::<16>(x, y, lambda, mode, &mut tried.levels, count)
            };
            let mut cost = cost + said(self, TRANSFORM_16);
            let luma = cost;
            let has_detail = tried.counts[0] > DETAIL;
            let hopeless = chosen.kind == PIXELS && luma > HOPELESS * best;
            if has_detail && facts.spread >= SPREAD && !hopeless {
                // The size is settled on luma alone, so chroma is coded once.
                let (mode, count) = (tried.modes[0], tried.counts[0]);
                let levels = tried.levels;
                let shown = self.state.luma_block(x, y);
                tried.kind = TRANSFORM_8;
                let mut parts = said(self, TRANSFORM_8);
                for part in 0..4 {
                    let (x, y) = (x + part % 2 * 8, y + part / 2 * 8);
                    let (mode, count) = (&mut tried.modes[part], &mut tried.counts[part]);
                    let levels = &mut tried.levels[part * 64..][..64];
                    parts += self.luma::<8>(x, y, lambda, mode, levels, count).0;
                    self.state.mark(x, y, 8, true);
                    if parts >= luma {
                        break;
                    }
                }
                self.state.mark(x, y, 16, false);
                if parts < luma {
                    cost = parts;
                } else {
                    tried.kind = TRANSFORM_16;
                    (tried.modes[0], tried.counts[0]) = (mode, count);
                    tried.levels = levels;
                    self.state.show_luma_block(x, y, &shown);
                }
            }
            if cost < best {
                let reference = Reference::Luma(tried.modes[0]);
                cost += self.block_chroma(x, y, reference, lambda, tried, spare);
            }
            if cost < best {
                best = cost;
                self.kept_block.save(&self.state, x, y, tried.sharp);
                std::mem::swap(chosen, tried);
            }
            if has_detail {
                tried.kind = COPY;
                let cost =
                    said(self, COPY) + self.copy(x, y, lambda, best, predicted, tried, spare);
                if cost < best {
                    best = cost;
                    self.kept_block.save(&self.state, x, y, tried.sharp);
                    std::mem::swap(chosen, tried);
                }
            }
            if !facts.few_colours && !facts.many_colours && facts.novel < NOVEL_LIMIT {
                try_pixels(self, &mut best, tried, chosen);
            }
        }
        if chosen.kind != PIXELS && chosen.kind != FLAT {
            self.kept_block.restore(&mut self.state, x, y);
        }
        best / lambda
    }

    /// Picks a block's alpha: exact, or transformed when it is soft enough that nothing
    /// clear or solid visibly changes.
    fn alpha(&mut self, x: usize, y: usize, chosen: &mut AlphaBlock) {
        let (mut least, mut most) = (255, 0);
        for (row, values) in chosen.values.as_chunks_mut::<16>().0.iter_mut().enumerate() {
            let from = &self.source.alpha[(y + row) * STRIDE + x..][..16];
            for (value, alpha) in values.iter_mut().zip(from) {
                *value = u32::from(*alpha);
                (least, most) = (least.min(*alpha), most.max(*alpha));
            }
        }
        chosen.kind = match (least, most) {
            (_, 0) => CLEAR,
            (255, _) => OPAQUE,
            _ => ALPHA_PIXELS,
        };
        if chosen.kind == ALPHA_PIXELS {
            self.soften_alpha(x, y, chosen);
        }
        code_alpha(&mut self.state, &mut Replay, x, y, chosen);
    }

    /// Switches a mixed alpha block to the transform when that is close and smaller.
    fn soften_alpha(&mut self, x: usize, y: usize, chosen: &mut AlphaBlock) {
        let base = strength_base(ALPHA_STRENGTH as u8);
        let lambda = LAMBDA * base * base;
        let context = contexts::ALPHA_KIND + self.state.alpha_context(x, y);
        let exact = chosen.values;
        let left = |prediction: &Samples<16>| -> Difference<16> {
            std::array::from_fn(|row| {
                std::array::from_fn(|column| {
                    exact[row * 16 + column] as f32 - f32::from(prediction[row][column])
                })
            })
        };
        let edges: Edges = edges::<16>(&self.state, ALPHA, x, y);
        let mut least = f32::INFINITY;
        let mut closest = [[0.0; 16]; 16];
        for mode in 0..MODES as u8 {
            let mut prediction = [[0; 16]; 16];
            predict(mode, &edges, &mut prediction);
            let left = left(&prediction);
            let size = sum(&left, f32::abs);
            if size < least {
                (least, closest, chosen.mode) = (size, left, mode);
            }
        }
        let coding = Coding {
            costs: &self.costs[..],
            is_chroma: false,
            energy: 3,
            strength: ALPHA_STRENGTH,
            lambda,
        };
        let mut room = [[0.0; 16]; 16];
        forward(&mut closest, &mut room, basis::<16>(chosen.mode));
        let (levels, count) = (&mut chosen.levels, &mut chosen.count);
        let said = self
            .model
            .bits(contexts::ALPHA_MODE, usize::from(chosen.mode))
            + self.model.bits(context, usize::from(ALPHA_TRANSFORM));
        let transformed =
            quantize(&coding, &mut self.state.magnitudes, &closest, levels, count) + lambda * said;
        rebuild_alpha(&mut self.state, x, y, chosen);
        let is_close = chosen.values.iter().zip(&exact).all(|(shown, exact)| {
            let allowed = if matches!(exact, 0 | 255) { 1 } else { 8 };
            shown.abs_diff(*exact) <= allowed
        });
        if is_close {
            self.trial
                .copy_range(&self.model, contexts::ALPHA_PIXEL..contexts::ALL);
            let mark = self.state.alphas.mark();
            let mut window = window::<true>(&mut self.state, x, y);
            let mut price = Price {
                model: &mut self.trial,
                bits: 0.0,
            };
            let alphas = &mut self.state.alphas;
            code_pixels::<true, _>(alphas, &mut price, &mut window, &exact, |_| true);
            let bits = price.bits + self.model.bits(context, usize::from(ALPHA_PIXELS));
            self.state.alphas.roll_back(&mark);
            if transformed < lambda * bits {
                chosen.kind = ALPHA_TRANSFORM;
                return;
            }
        }
        chosen.values = exact;
    }

    /// Picks everything about a superblock and leaves the state as it was, except for
    /// samples: those are what the choices show.
    pub fn superblock(&mut self, x: usize, y: usize, chosen: &mut Superblock, spare: &mut Spare) {
        if self.state.has_alpha {
            let mark = self.state.alphas.mark();
            let mut visible = false;
            for (i, x, y) in self.state.blocks(x, y) {
                self.alpha(x, y, &mut chosen.alpha[i]);
                visible |= chosen.alpha[i].kind != CLEAR;
            }
            self.state.alphas.roll_back(&mark);
            if !visible {
                return;
            }
        }
        let before = self.state.strength;
        chosen.strength = self.strength(x, y);
        self.state.strength = chosen.strength;
        let base = strength_base(chosen.strength);
        self.lambda = LAMBDA * base * base;
        let is_uniform = self.is_uniform(x, y);
        self.tolerance = if is_uniform {
            EXACT
        } else {
            (2.0 * base) as i32
        };
        let vectors = self.state.vectors;
        let mark = self.state.colours.mark();

        let whole = if is_uniform {
            chosen.whole = false;
            f32::INFINITY
        } else {
            self.whole(x, y, chosen)
        };
        if !chosen.whole {
            let context = contexts::SPLIT + self.state.whole_context(x, y);
            let mut split = if self.state.fits_whole(x, y) {
                self.model.bits(context, 0)
            } else {
                0.0
            };
            // What the blocks so far cost foretells the rest, going by their activity.
            let mut seen = 0.0;
            let total: f32 = self
                .state
                .blocks(x, y)
                .map(|(_, x, y)| self.source.facts[block(x, y)].activity + 1.0)
                .sum();
            for (i, x, y) in self.state.blocks(x, y) {
                if self.state.has_alpha && self.state.alpha_kinds[block(x, y)] == CLEAR {
                    skip_block(&mut self.state, x, y);
                    continue;
                }
                split += self.block(x, y, &mut chosen.blocks[i], spare);
                seen += self.source.facts[block(x, y)].activity + 1.0;
                if split >= whole || split * total > seen * whole * FORETOLD {
                    chosen.whole = true;
                    break;
                }
                code_block(&mut self.state, &mut Replay, x, y, &mut chosen.blocks[i]);
            }
            if chosen.whole {
                self.kept_whole.restore(&mut self.state, x, y);
            }
        }
        self.state.colours.roll_back(&mark);
        self.state.vectors = vectors;
        self.state.strength = before;
        for (_, x, y) in self.state.blocks(x, y) {
            self.state.mark(x, y, 16, false);
        }
    }

    /// Whether a superblock is one colour. Its blocks then code that colour exactly, for
    /// less than a transform takes to come close.
    fn is_uniform(&self, x: usize, y: usize) -> bool {
        let colour = self.source.rgb[y * STRIDE + x];
        let columns = x..(x + 32).min(self.state.width);
        let mut rows = self.source.rgb[y * STRIDE..].chunks(STRIDE);
        let mut rows = (&mut rows).take(self.state.height.min(y + 32) - y);
        rows.all(|row| row[columns.clone()].iter().all(|other| *other == colour))
    }

    /// Coarser steps where detail hides them: the middle at an activity of 8, one step
    /// more per doubling, judged by the calmer half of the superblock.
    fn strength(&self, x: usize, y: usize) -> u8 {
        let mut activity = [0.0; 4];
        let mut count = 0;
        for (_, x, y) in self.state.blocks(x, y) {
            activity[count] = self.source.facts[block(x, y)].activity;
            count += 1;
        }
        activity[..count].sort_unstable_by(f32::total_cmp);
        let activity = (activity[0] + activity[count / 2]) / 2.0;
        let strength = f32::from(MIDDLE_STRENGTH) + ((activity + 2.0) / 10.0).log2();
        strength.round().clamp(0.0, (STRENGTHS - 1) as f32) as u8
    }

    /// Tries one 32x32 transform and returns its cost in bits. Sets `chosen.whole` when
    /// that is so cheap that splitting is not worth trying.
    fn whole(&mut self, x: usize, y: usize, chosen: &mut Superblock) -> f32 {
        chosen.whole = false;
        if !self.state.fits_whole(x, y) {
            return f32::INFINITY;
        }
        let at = [(0, 0), (16, 0), (0, 16), (16, 16)].map(|(dx, dy)| block(x + dx, y + dy));
        let facts = at.map(|at| self.source.facts[at]);
        let unevenness = unevenness(facts.map(|facts| facts.activity));
        let spread = facts.iter().map(|facts| facts.spread).fold(0.0, f32::max);
        let is_even = unevenness < 2.5 && unevenness * spread < 6.0;
        let has_drawing = facts
            .iter()
            .any(|facts| facts.few_colours && facts.activity > 2.0);
        if !is_even || has_drawing {
            return f32::INFINITY;
        }
        let lambda = self.masked_lambda(&at);
        let loss: f32 = facts.iter().map(|facts| facts.chroma_loss).sum();
        let (levels, count) = (&mut chosen.levels, &mut chosen.count);
        let (luma, _) = self.luma::<32>(x, y, lambda, &mut chosen.mode, levels, count);
        let reference = Reference::Luma(chosen.mode);
        let chroma = self.chroma::<16, false>(x, y, reference, lambda, &mut chosen.chroma);
        let context = contexts::SPLIT + self.state.whole_context(x, y);
        let cost = (luma + CHROMA_WEIGHT * loss + chroma) / lambda + self.model.bits(context, 1);
        if cost < WHOLE_BITS {
            chosen.whole = true;
        } else {
            self.kept_whole.save(&self.state, x, y, false);
        }
        cost
    }
}
