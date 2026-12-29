//! Pixels to objects.

mod choose;
mod quantize;
mod source;
pub mod train;

use crate::entropy::{Counts, Model, Record, Writer};
use crate::state::AREA;
use crate::syntax::{Superblock, code_superblock, contexts};
use crate::{Form, HEADER_BYTES, Header, MAX_SIDE, start_model};
use choose::{Chooser, Spare};

/// Resource bound: symbols and raw bits an object is written from. Noise in all four
/// channels takes nine per pixel. A tile that needs more is stored plain, so this caps
/// memory and never what can be encoded.
const CHOICES: usize = 10 * AREA;

/// Encodes tiles, reusing its memory from one to the next. The same tile always gives
/// the same object, whatever was encoded before it.
pub struct Encoder {
    start: Model,
    chooser: Chooser,
    record: Record,
    superblock: Box<Superblock>,
    spare: Box<Spare>,
}

impl Default for Encoder {
    fn default() -> Self {
        Self::new()
    }
}

impl Encoder {
    /// Memory one encoder holds, all of it from [`Encoder::new`] on.
    pub const BYTES: usize = size_of::<Self>()
        + Chooser::BYTES
        + Model::bytes(contexts::ALL)
        + CHOICES * 4
        + size_of::<Superblock>()
        + size_of::<Spare>();

    pub fn new() -> Self {
        Self::starting_from(start_model())
    }

    fn starting_from(start: Model) -> Self {
        Self {
            chooser: Chooser::new(&start),
            start,
            record: Record::new(CHOICES),
            superblock: Box::new(Superblock::NONE),
            spare: Box::new(Spare::NONE),
        }
    }

    /// Encodes tightly packed RGBA rows with straight alpha into the front of `out`,
    /// which must hold [`crate::MAX_OBJECT_BYTES`], and returns the object's length.
    /// Nothing of the tile is left in `out` past that length. The
    /// colour of a fully transparent pixel is not kept. Returns `None` when `cancelled`
    /// says so, which is asked before every row of 32 pixels.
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
        mut counts: Option<&mut Counts>,
    ) -> Option<usize> {
        let mut header = Header::new(width, height, Form::Opaque).expect("a tile's sides");
        assert_eq!(rgba.len(), width * height * 4, "a tile's pixels");
        let chooser = &mut self.chooser;
        chooser.model.copy_from(&self.start);
        // The state is as large as the tile from here on, so a wipe covers all of it.
        chooser.state.begin(width, height, false);
        if chooser.source.take(width, height, rgba) {
            chooser.state.begin(width, height, true);
            header.form = Form::Alpha;
        }
        self.record.clear();
        for y in (0..chooser.state.height).step_by(32) {
            if cancelled() {
                return None;
            }
            chooser.refresh_costs();
            for x in (0..chooser.state.width).step_by(32) {
                chooser.superblock(x, y, &mut self.superblock, &mut self.spare);
                let mut writer = Writer {
                    model: &mut chooser.model,
                    record: &mut self.record,
                    counts: counts.as_deref_mut(),
                };
                code_superblock(&mut chooser.state, &mut writer, x, y, &mut self.superblock);
            }
        }
        let (head, body) = out.split_at_mut(HEADER_BYTES);
        let body = &mut body[..rgba.len()];
        let length = self.record.write(body).unwrap_or_else(|| {
            header.form = Form::Plain;
            body.copy_from_slice(rgba);
            rgba.len()
        });
        head.copy_from_slice(&header.bytes());
        Some(HEADER_BYTES + length)
    }

    /// Wipes every trace of the tiles encoded since the last wipe.
    pub fn wipe(&mut self) {
        self.chooser.wipe(&self.start);
        self.record.wipe();
        *self.superblock = Superblock::NONE;
        *self.spare = Spare::NONE;
    }
}

const _: () = assert!(MAX_SIDE.next_multiple_of(16) == crate::state::STRIDE);

#[cfg(test)]
#[expect(clippy::cast_possible_truncation, reason = "a pattern that wraps")]
mod tests {
    use super::*;

    #[test]
    fn a_wipe_leaves_nothing_of_the_tile() {
        let mut encoder = Encoder::new();
        assert!(encoder.chooser.is_clear());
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
            assert!(!encoder.chooser.is_clear());
            encoder.wipe();
            assert!(encoder.chooser.is_clear());
            // Stopping halfway leaves just as little.
            let mut rows = 0;
            encoder.encode(width, height, &rgba, &mut out, || {
                rows += 1;
                rows == 2
            });
            encoder.wipe();
            assert!(encoder.chooser.is_clear());
        }
    }
}
