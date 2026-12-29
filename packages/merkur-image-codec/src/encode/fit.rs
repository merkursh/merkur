//! Choosing a tile's plan: whether its colours recur, and least-squares weights for its
//! predictions. Only encoders do this, so it may use floating point.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    reason = "weights are clamped to bytes first, and counts are small"
)]

use crate::MAX_SIDE;
use crate::plan::{CLASSES, KINDS, Plan, Style, TAPS, Weights};
use crate::predict::{CHANNELS, KIND, class, split};
use crate::state::State;

/// The weights that are free: all but N's.
const FREE: usize = TAPS - 1;
/// Products of the five neighbours, less N, with each other and with the pixel. Two more
/// columns fill a SIMD register and stay zero.
type Moments = [[f32; 8]; FREE];

/// One row in this many is looked at.
const ROWS: usize = 8;
/// How strongly a tile's weights are drawn to the ones every tile starts from.
const PULL: f64 = 400.0;
/// Fewer pixels than this do not earn a class its own weights.
const ENOUGH: u32 = 64;
/// Colours a tile of few colours can have, and slots enough to count them quickly.
const FEW: usize = 768;
const SLOTS: usize = 2048;

type Channels = [[i16; CHANNELS]; MAX_SIDE];

pub struct Fit {
    /// This row and the two above it.
    rows: Box<[Channels; 3]>,
    moments: Box<[[Moments; CLASSES]; KINDS]>,
    pixels: [u32; CLASSES],
    errors: Vec<[f32; 3]>,
    colours: Box<[u32; SLOTS]>,
}

const SAMPLES: usize = MAX_SIDE.div_ceil(ROWS) * MAX_SIDE;

impl Fit {
    /// What the boxes hold.
    pub const BYTES: usize = size_of::<[Channels; 3]>()
        + size_of::<[[Moments; CLASSES]; KINDS]>()
        + SAMPLES * size_of::<[f32; 3]>()
        + SLOTS * 4;

    pub fn new() -> Self {
        Self {
            rows: Box::new([[[0; CHANNELS]; MAX_SIDE]; 3]),
            moments: Box::new([[[[0.0; 8]; FREE]; CLASSES]; KINDS]),
            pixels: [0; CLASSES],
            errors: Vec::with_capacity(SAMPLES),
            colours: Box::new([0; SLOTS]),
        }
    }

    pub fn clear(&mut self) {
        self.moments.as_flattened_mut().fill([[0.0; 8]; FREE]);
        self.pixels = [0; CLASSES];
    }

    pub fn wipe(&mut self) {
        self.clear();
        self.rows.as_flattened_mut().fill([0; CHANNELS]);
        self.errors.fill([0.0; 3]);
        self.errors.clear();
        self.colours.fill(0);
    }

    #[cfg(test)]
    pub fn is_clear(&self) -> bool {
        let rows = self.rows.as_flattened().as_flattened();
        let moments = self.moments.as_flattened().as_flattened().as_flattened();
        rows.iter().all(|value| *value == 0)
            && moments.iter().all(|value| *value == 0.0)
            && self.pixels == [0; CLASSES]
            && self.errors.is_empty()
            && self.colours.iter().all(|value| *value == 0)
    }

    /// Chooses how to code the tile in `state`.
    pub fn plan(&mut self, state: &State, start: &Weights, alpha: bool) -> Plan {
        let mut plan = Plan {
            style: Style::Few,
            weights: *start,
            cross: [0; 3],
        };
        if !alpha && self.few_colours(state) {
            return plan;
        }
        plan.style = if colours_recur(state) {
            Style::Mixed
        } else {
            Style::Smooth
        };
        self.clear();
        self.gather(state, ROWS, alpha);
        let own = self.solve(Some(start));
        for (class, pixels) in self.pixels.iter().enumerate() {
            if *pixels >= ENOUGH {
                for kind in 0..if alpha { KINDS } else { KINDS - 1 } {
                    plan.weights.0[kind][class] = own.0[kind][class];
                }
            }
        }
        plan.cross = self.cross(state, &plan.weights);
        plan
    }

    /// Counts colours until there are too many.
    fn few_colours(&mut self, state: &State) -> bool {
        let most = FEW.min(state.width * state.height / 16);
        self.colours.fill(0);
        let mut count = 0;
        for y in 0..state.height {
            let mut last = 0;
            for pixel in &state.pixels[State::row(y)..][..state.width] {
                if *pixel == last {
                    continue;
                }
                last = *pixel;
                let mut slot = (pixel.wrapping_mul(0x9e37_79b1) >> 21) as usize;
                while self.colours[slot] != 0 && self.colours[slot] != *pixel {
                    slot = (slot + 1) % SLOTS;
                }
                if self.colours[slot] == 0 {
                    // An opaque pixel is never zero.
                    self.colours[slot] = *pixel;
                    count += 1;
                    if count > most {
                        return false;
                    }
                }
            }
        }
        true
    }

    pub fn gather(&mut self, state: &State, step: usize, alpha: bool) {
        let channels = if alpha { CHANNELS } else { CHANNELS - 1 };
        let (moments, pixels) = (&mut self.moments, &mut self.pixels);
        each(&mut self.rows, state, step, |[row, n, nn], x| {
            let class = class(n[x][0], n[x - 1][0], n[x + 1][0], nn[x][0]);
            let class = usize::from(class.unsigned_abs()) % CLASSES;
            pixels[class] += 1;
            for channel in 0..channels {
                let from = n[x][channel];
                let near = [
                    row[x - 1][channel],
                    n[x - 1][channel],
                    n[x + 1][channel],
                    row[x - 2][channel],
                    nn[x][channel],
                    row[x][channel],
                    from,
                    from,
                ]
                .map(|value| f32::from(value - from));
                // Large differences are rare and say little about the rest.
                let size = near[0].abs() + near[1].abs() + near[2].abs() + near[5].abs();
                let weight = 1.0 / (2.0 + size);
                for (sums, by) in moments[KIND[channel]][class].iter_mut().zip(near) {
                    for (sum, value) in sums.iter_mut().zip(near) {
                        *sum += weight * by * value;
                    }
                }
            }
        });
    }

    /// The weights that leave the least error, drawn to `start` where there is little to
    /// go by.
    pub fn solve(&self, start: Option<&Weights>) -> Weights {
        let pull = if start.is_some() { PULL } else { PULL / 4.0 };
        Weights(std::array::from_fn(|kind| {
            std::array::from_fn(|class| {
                let mut rows = self.moments[kind][class].map(|row| row.map(f64::from));
                let towards =
                    start.map_or([0; FREE], |start| Weights::stored(start.0[kind][class]));
                for (i, row) in rows.iter_mut().enumerate() {
                    row[i] += pull;
                    row[FREE] += pull * f64::from(towards[i]) / 64.0;
                }
                for i in 0..FREE {
                    let pivot = rows[i];
                    for (_, row) in rows.iter_mut().enumerate().filter(|(row, _)| *row != i) {
                        let factor = row[i] / pivot[i];
                        for (value, pivot) in row.iter_mut().zip(pivot) {
                            *value -= factor * pivot;
                        }
                    }
                }
                let weight = |i: usize| rows[i][FREE] / rows[i][i] * 64.0;
                Weights::from_stored(std::array::from_fn(|i| {
                    weight(i).round().clamp(-63.0, 63.0) as i8
                }))
            })
        }))
    }

    /// How much of a channel's error the ones before it explain, or nothing where saying so
    /// would not pay.
    fn cross(&mut self, state: &State, weights: &Weights) -> [i8; 3] {
        let errors = &mut self.errors;
        errors.clear();
        let mut sums = [[0.0f32; 3]; 3];
        each(&mut self.rows, state, ROWS, |[row, n, nn], x| {
            let class = class(n[x][0], n[x - 1][0], n[x + 1][0], nn[x][0]);
            let class = usize::from(class.unsigned_abs()) % CLASSES;
            let error: [f32; 3] = std::array::from_fn(|channel| {
                let near = [row[x - 1], n[x], n[x - 1], n[x + 1], row[x - 2], nn[x]];
                let products = near.iter().zip(weights.0[KIND[channel]][class]);
                let guess: i32 = products
                    .map(|(near, weight)| i32::from(near[channel]) * i32::from(weight))
                    .sum();
                (i32::from(row[x][channel]) - ((guess + 32) >> 6)) as f32
            });
            errors.push(error);
            let size = error[0].abs() + error[1].abs() + error[2].abs();
            let weight = 1.0 / (8.0 + size * size);
            for (sums, by) in sums.iter_mut().zip(error) {
                for (sum, value) in sums.iter_mut().zip(error) {
                    *sum += weight * by * value;
                }
            }
        });
        let [[gg, ..], [gr, rr, _], [gb, rb, _]] = sums;
        let (gg, rr) = (gg + 2.0, rr + 2.0);
        let determinant = gg * rr - gr * gr;
        let (green, red) = (
            (gb * rr - rb * gr) / determinant,
            (rb * gg - gb * gr) / determinant,
        );
        // Red's error is what is left once green's share is gone from it.
        let share = gr / gg;
        let cross = [share, green + red * share, red]
            .map(|share| (share * 64.0).round().clamp(-127.0, 127.0) as i8);
        // The sample stands for eight times as many pixels, so this asks for far more than
        // the three bytes cost.
        let pays = price(errors, cross) + 60.0 < price(errors, [0; 3]);
        if pays { cross } else { [0; 3] }
    }
}

/// Calls `visit` for the pixels of every `step`th row that no neighbour names, with
/// this row and the two above it.
fn each(
    rows: &mut [Channels; 3],
    state: &State,
    step: usize,
    mut visit: impl FnMut(&[Channels; 3], usize),
) {
    let width = state.width;
    for y in (2..state.height).step_by(step) {
        for (up, channels) in rows.iter_mut().enumerate() {
            let row = &state.pixels[State::row(y - up)..][..width];
            for (channels, pixel) in channels.iter_mut().zip(row) {
                *channels = split(*pixel);
            }
        }
        let row = &state.pixels[State::row(y)..][..width];
        let above = &state.pixels[State::row(y - 1)..][..width];
        for x in 2..width - 1 {
            let value = row[x];
            let named = (value == row[x - 1])
                | (value == above[x])
                | (value == above[x - 1])
                | (value == above[x + 1]);
            if !named {
                visit(rows, x);
            }
        }
    }
}

/// Roughly the bits a set of errors takes.
fn price(errors: &[[f32; 3]], cross: [i8; 3]) -> f32 {
    let [green_red, green_blue, red_blue] = cross.map(|share| f32::from(share) / 64.0);
    // Close to a logarithm: the exponent, and the fraction in place of its logarithm.
    let bits = |error: f32| (1.0 + error.abs()).to_bits() as f32 / (1 << 23) as f32 - 127.0;
    errors
        .iter()
        .map(|[green, red, blue]| {
            let red = red - green_red * green;
            bits(red) + bits(blue - green_blue * green - red_blue * red)
        })
        .sum()
}

/// Whether enough pixels equal a neighbour for guesses at whole colours to be worth making.
fn colours_recur(state: &State) -> bool {
    let (mut same, mut all) = (0, 0);
    for y in (1..state.height).step_by(2) {
        let row = &state.pixels[State::row(y)..][..state.width];
        let above = &state.pixels[State::row(y - 1) + 1..][..state.width - 1];
        for (pair, above) in row.windows(2).zip(above) {
            same += usize::from((pair[1] == pair[0]) | (pair[1] == *above));
        }
        all += state.width - 1;
    }
    same * 50 > all
}
