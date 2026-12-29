//! Fitting the start table to a set of tiles.

use super::Encoder;
use crate::entropy::{Counts, Model, SYMBOLS};
use crate::syntax::contexts;

/// How often each symbol was coded in each context.
pub struct Observations(Counts);

impl Default for Observations {
    fn default() -> Self {
        Self(vec![[0; SYMBOLS]; contexts::ALL])
    }
}

impl Observations {
    /// Encodes a tile, starting from `table`, and adds what it says.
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

    /// The table a next round starts from, as `src/start.bin` holds it.
    pub fn table(&self) -> Vec<u8> {
        Model::trained(&self.0).store()
    }
}

/// An encoder that starts from `table` instead of the built-in one, or from nothing.
pub fn start_table(table: Option<&[u8]>) -> Encoder {
    Encoder::starting_from(table.map_or_else(
        || Model::flat(contexts::ALL),
        |table| Model::load(table, contexts::ALL),
    ))
}
