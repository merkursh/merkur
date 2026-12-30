//! Fitting what every tile starts from to a set of tiles.

use super::Encoder;
use super::fit::Fit;
use crate::entropy::{Counts, Model, SYMBOLS};
use crate::plan::Start;
use crate::state::State;
use crate::walk::contexts;

/// How often each symbol was coded in each context.
pub struct Observations(Counts);

impl Default for Observations {
    fn default() -> Self {
        Self(vec![[0; SYMBOLS]; contexts::ALL])
    }
}

impl Observations {
    /// Encodes a tile, adds what it says and returns the object's length.
    pub fn observe(
        &mut self,
        encoder: &mut Encoder,
        (width, height): (usize, usize),
        rgba: &[u8],
    ) -> usize {
        let mut out = vec![0; crate::MAX_OBJECT_BYTES];
        encoder
            .encode_counting(width, height, rgba, &mut out, || false, Some(&mut self.0))
            .expect("nothing cancels this")
    }

    pub fn add(&mut self, other: &Self) {
        for (sum, counts) in self.0.iter_mut().zip(&other.0) {
            for (sum, count) in sum.iter_mut().zip(counts) {
                *sum += count;
            }
        }
    }

    /// `start` with probabilities from these counts, as `src/start.bin` holds it.
    pub fn improve(&self, start: &[u8]) -> Vec<u8> {
        let mut start = Start::load(start);
        start.model = Model::trained(&self.0);
        start.store()
    }
}

/// Weights fitted to all the tiles, with no probabilities yet. The first round starts from
/// this.
pub fn first_start(tiles: &[((usize, usize), &[u8])]) -> Vec<u8> {
    let mut fit = Fit::new();
    let mut state = State::new();
    for ((width, height), rgba) in tiles {
        let alpha = state.take(*width, *height, rgba);
        fit.gather(&state, 1, alpha);
    }
    let model = Model::flat(contexts::ALL);
    let weights = fit.solve(None);
    Start { model, weights }.store()
}

/// An encoder that starts from `start` instead of the built-in file.
pub fn encoder_from(start: &[u8]) -> Encoder {
    Encoder::starting_from(Start::load(start))
}
