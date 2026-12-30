//! Pixels to objects.

mod fit;
pub mod train;

use crate::entropy::{Bits, Counts, Model, Record, Writer};
use crate::plan::{Plan, Start};
use crate::state::State;
use crate::walk::{contexts, walk};
use crate::{Form, HEADER_BYTES, Header, MAX_SIDE, START};
use fit::Fit;

const PIXELS: usize = MAX_SIDE * MAX_SIDE;
/// The most symbols a tile can take: for each pixel whether a run starts, a guess, and an
/// error in two parts for each channel.
const SYMBOLS: usize = 10 * PIXELS;
/// The most bytes its raw bits can take: fewer than 40 bits a pixel.
const RAW_BYTES: usize = 5 * PIXELS;

/// Encodes tiles, reusing its memory from one to the next. The same tile always gives
/// the same object, whatever was encoded before it.
pub struct Encoder {
    start: Start,
    model: Model,
    state: State,
    fit: Fit,
    record: Record,
    bits: Bits,
}

impl Default for Encoder {
    fn default() -> Self {
        Self::new()
    }
}

impl Encoder {
    /// Memory one encoder holds, all of it from [`Encoder::new`] on.
    pub const BYTES: usize = size_of::<Self>()
        + 2 * Model::bytes(contexts::ALL)
        + State::BYTES
        + Fit::BYTES
        + SYMBOLS * 4
        + RAW_BYTES;

    pub fn new() -> Self {
        Self::starting_from(Start::load(START))
    }

    fn starting_from(start: Start) -> Self {
        Self {
            model: start.model.clone(),
            start,
            state: State::new(),
            fit: Fit::new(),
            record: Record::new(SYMBOLS),
            bits: Bits::new(RAW_BYTES),
        }
    }

    /// Encodes tightly packed RGBA rows with straight alpha into the front of `out`,
    /// which must hold [`crate::MAX_OBJECT_BYTES`], and returns the object's length.
    /// Nothing of the tile is left in `out` past that length. Every pixel comes back as it
    /// is, except that a fully transparent one has no colour: it comes back as zeros.
    /// Returns `None` when `cancelled` says so, which is asked before every 32 rows.
    ///
    /// # Panics
    ///
    /// When a side is not a tile's, or `rgba` is not `width * height * 4` bytes.
    pub fn encode(
        &mut self,
        width: usize,
        height: usize,
        rgba: &[u8],
        out: &mut [u8],
        cancelled: impl FnMut() -> bool,
    ) -> Option<usize> {
        self.encode_counting(width, height, rgba, out, cancelled, None)
    }

    #[expect(
        clippy::unwrap_in_result,
        reason = "`None` says cancelled; a side no tile has is the caller's mistake, as documented"
    )]
    fn encode_counting(
        &mut self,
        width: usize,
        height: usize,
        rgba: &[u8],
        out: &mut [u8],
        mut cancelled: impl FnMut() -> bool,
        counts: Option<&mut Counts>,
    ) -> Option<usize> {
        let mut header = Header::new(width, height, Form::Opaque).expect("a tile's sides");
        assert_eq!(rgba.len(), width * height * 4, "a tile's pixels");
        let alpha = self.state.take(width, height, rgba);
        if alpha {
            header.form = Form::Alpha;
        }
        self.record.clear();
        self.bits.clear();
        self.model.copy_from(&self.start.model);
        let plan = self.fit.plan(&self.state, &self.start.weights, alpha);
        let mut writer = Writer {
            model: &mut self.model,
            record: &mut self.record,
            bits: &mut self.bits,
            counts,
        };
        for y in (0..height).step_by(32) {
            if cancelled() {
                return None;
            }
            walk(&mut writer, &mut self.state, &plan, y..(y + 32).min(height));
        }
        let (head, body) = out.split_at_mut(HEADER_BYTES);
        let body = &mut body[..rgba.len()];
        let length = self.write(&plan, body).unwrap_or_else(|| {
            header.form = Form::Plain;
            for (y, out) in body.chunks_exact_mut(width * 4).enumerate() {
                self.state.show(y, out);
            }
            rgba.len()
        });
        head.copy_from_slice(&header.bytes());
        Some(HEADER_BYTES + length)
    }

    /// Writes a coded body, or returns `None` when it is no shorter than the pixels.
    fn write(&self, plan: &Plan, body: &mut [u8]) -> Option<usize> {
        let mut stored = [0; Plan::BYTES];
        let length = plan.store(&self.start.weights, &mut stored);
        let (head, rest) = body.split_at_mut_checked(length)?;
        head.copy_from_slice(&stored[..length]);
        let symbols = self.record.write(rest)?;
        let bits = self.bits.write(&mut rest[symbols..])?;
        Some(length + symbols + bits)
    }

    /// Wipes every trace of the tiles encoded since the last wipe.
    pub fn wipe(&mut self) {
        self.model.copy_from(&self.start.model);
        self.state.wipe();
        self.fit.wipe();
        self.record.wipe();
        self.bits.wipe();
    }
}

#[cfg(test)]
#[expect(clippy::cast_possible_truncation, reason = "a pattern that wraps")]
mod tests {
    use super::*;

    fn is_clear(encoder: &Encoder) -> bool {
        encoder.state.is_clear()
            && encoder.fit.is_clear()
            && encoder.record.is_clear()
            && encoder.bits.is_clear()
    }

    #[test]
    fn a_wipe_leaves_nothing_of_the_tile() {
        let mut encoder = Encoder::new();
        assert!(is_clear(&encoder));
        let mut out = vec![0; crate::MAX_OBJECT_BYTES];
        for (width, height) in [(MAX_SIDE, MAX_SIDE), (40, 90), (MAX_SIDE, 3)] {
            // Opaque and transparent, smooth and busy, so that every plane is used.
            let rgba: Vec<u8> = (0..height * width)
                .flat_map(|i| {
                    let (x, y) = (i % width, i / width);
                    let busy = (x * y % 251) as u8;
                    let alpha = if x < 60 { 255 } else { (x + y) as u8 };
                    [x as u8, if y < 50 { busy } else { 90 }, busy, alpha]
                })
                .collect();
            encoder
                .encode(width, height, &rgba, &mut out, || false)
                .unwrap();
            assert!(!is_clear(&encoder));
            encoder.wipe();
            assert!(is_clear(&encoder));
            // Stopping halfway leaves just as little.
            let mut rows = 0;
            encoder.encode(width, height, &rgba, &mut out, || {
                rows += 1;
                rows == 2
            });
            encoder.wipe();
            assert!(is_clear(&encoder));
        }
    }
}
