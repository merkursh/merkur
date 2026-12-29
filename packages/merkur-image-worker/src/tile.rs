//! Allocation-free encoding of one validated source region into a tile object.
//! The bounded processing owner supplies its reusable encoder and scratch. This
//! module never accepts a compressed source or allocates a retained output object.
use crate::frame::Raster;
use merkur_graphics::budget::{Lease, Usage};
#[cfg(test)]
use merkur_graphics::processing::Pixels;
use merkur_graphics::tile::{TILE_RGBA_BYTES, TILE_SIDE, TileShape};
use zeroize::Zeroize;

/// Resource bound for all retained encoder allocations plus owner metadata.
pub const ENCODER_BYTES: usize = merkur_image_codec::Encoder::BYTES
    + TILE_RGBA_BYTES
    + crate::pyramid::ROW_BYTES
    + size_of::<Encoder>();

/// Validate exact pyramid coordinates before allocating an encoder or transport owner.
pub fn level_shape(source: &impl Raster, level: u8, x: u32, y: u32) -> Option<TileShape> {
    crate::pyramid::shape(source, level, x, y)
}

pub struct Encoder {
    codec: merkur_image_codec::Encoder,
    /// The tile being encoded, as RGBA rows with its gutters.
    pixels: Box<[u8]>,
    pixels_used: usize,
    rows: crate::pyramid::Rows,
    _lease: Lease,
}

impl Encoder {
    #[cfg(test)]
    pub(crate) fn scratch_is_clear(&self) -> bool {
        self.pixels.iter().all(|byte| *byte == 0) && self.rows.is_clear()
    }

    /// Admission precedes every allocation.
    pub fn new(lease: Lease) -> Option<Self> {
        let charge = lease.charge();
        if charge.bytes < ENCODER_BYTES || charge.objects < 1 {
            return None;
        }
        Some(Self {
            codec: merkur_image_codec::Encoder::new(),
            pixels: vec![0; TILE_RGBA_BYTES].into_boxed_slice(),
            pixels_used: 0,
            rows: crate::pyramid::Rows::new(),
            _lease: lease,
        })
    }

    pub const fn charge() -> Usage {
        Usage {
            bytes: ENCODER_BYTES,
            objects: 1,
        }
    }

    /// Clear only the footprint visited since the last checkout. Marking the
    /// span before encoding also covers cancellation and unwinding mid-row.
    pub(crate) fn clear_scratch(&mut self) {
        crate::encoding::wipe(&mut self.pixels[..self.pixels_used]);
        self.pixels_used = 0;
        self.rows.clear();
        self.codec.wipe();
    }

    /// Encodes one tile of one pyramid level into output storage the caller supplies and
    /// charges, and returns its shape and length. Reduction and encoding share one
    /// admitted context: no mip allocation or blocking-task handoff occurs between levels.
    /// `cancelled` is asked before every reduced row and every row of 32 tile pixels.
    pub fn encode_level(
        &mut self,
        source: &impl Raster,
        level: u8,
        tile: [u32; 2],
        output: &mut [u8],
        mut cancelled: impl FnMut() -> bool,
    ) -> Option<(TileShape, usize)> {
        let [x, y] = tile;
        let shape = level_shape(source, level, x, y)?;
        self.pixels_used = self.pixels_used.max(shape.bytes());
        if level == 0 {
            copy(source, x, y, shape, &mut self.pixels);
        } else {
            self.rows
                .tile(source, level, x, y, &mut self.pixels, &mut cancelled)?;
        }
        let length = self.codec.encode(
            usize::from(shape.width()),
            usize::from(shape.height()),
            &self.pixels[..shape.bytes()],
            output,
            cancelled,
        )?;
        Some((shape, length))
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        self.pixels.zeroize();
        self.codec.wipe();
    }
}

/// Copies a full-resolution tile. The final interior is clipped to the source dimensions;
/// gutters sample neighbouring source pixels, clamping only at the source edge.
fn copy(source: &impl Raster, x: u32, y: u32, shape: TileShape, pixels: &mut [u8]) {
    let x = x * TILE_SIDE as u32;
    let y = y * TILE_SIDE as u32;
    let interior = usize::from(shape.width()) - 2;
    let rows = pixels[..shape.bytes()].chunks_exact_mut(shape.stride());
    for (row, out) in rows.enumerate() {
        let y = (y + row as u32).saturating_sub(1).min(source.height() - 1);
        let (left, rest) = out.split_at_mut(4);
        let (middle, right) = rest.split_at_mut(interior * 4);
        let after = (x + interior as u32).min(source.width() - 1);
        for (mut out, mut x) in [(left, x.saturating_sub(1)), (middle, x), (right, after)] {
            while !out.is_empty() {
                let run = source.run(x, y);
                let count = out.len().min(run.len());
                out[..count].copy_from_slice(&run[..count]);
                x += (count / 4) as u32;
                out = &mut out[count..];
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use merkur_graphics::budget::Budget;
    use merkur_graphics::tile::{TILE_ENCODED_BYTES, TileVerifier, object_root};
    use merkur_image_codec::Decoder;

    fn encoder() -> Encoder {
        let budget = Budget::new(Encoder::charge());
        Encoder::new(budget.reserve(Encoder::charge()).unwrap()).unwrap()
    }

    fn patterned(w: u32, h: u32) -> Pixels {
        let rgba = (0..w * h * 4).map(|i| (i * 37 + i / 91) as u8);
        Pixels::new(w, h, rgba.collect()).unwrap()
    }

    /// The pixels the encoder is handed for a tile, found one by one.
    fn expected(source: &Pixels, x: u32, y: u32, shape: TileShape) -> Vec<u8> {
        let mut rgba = Vec::with_capacity(shape.bytes());
        for row in 0..u32::from(shape.height()) {
            let sy = (y * TILE_SIDE as u32 + row).saturating_sub(1);
            let sy = sy.min(source.height() - 1);
            for column in 0..u32::from(shape.width()) {
                let sx = (x * TILE_SIDE as u32 + column).saturating_sub(1);
                let sx = sx.min(source.width() - 1);
                let at = ((sy * source.width() + sx) * 4) as usize;
                rgba.extend_from_slice(&source.rgba()[at..at + 4]);
            }
        }
        rgba
    }

    #[test]
    fn every_level_encodes_exact_pixels_including_every_gutter() {
        let mut streamed = encoder();
        let mut output = vec![0; TILE_ENCODED_BYTES];
        for (w, h) in [
            (1, 1),
            (1, 519),
            (513, 1),
            (1027, 519),
            (16384, 1),
            (1, 16384),
        ] {
            let source = patterned(w, h);
            let max_level = w.max(h).next_power_of_two().ilog2() as u8;
            let mut previous = None;
            for level in 0..=max_level {
                if level > 0 {
                    previous = Some(
                        crate::pyramid::reduce(previous.as_ref().unwrap_or(&source), || false)
                            .unwrap(),
                    );
                }
                let reference = previous.as_ref().unwrap_or(&source);
                // Reverse order also proves that memoized scratch from an earlier
                // tile/level/source cannot survive the next request's setup.
                for y in (0..reference.height().div_ceil(TILE_SIDE as u32)).rev() {
                    for x in (0..reference.width().div_ceil(TILE_SIDE as u32)).rev() {
                        let (shape, _) = streamed
                            .encode_level(&source, level, [x, y], &mut output, || false)
                            .unwrap();
                        assert_eq!(Some(shape), level_shape(reference, 0, x, y));
                        assert!(
                            streamed.pixels[..shape.bytes()] == expected(reference, x, y, shape),
                            "{w}x{h}, level {level}, tile {x},{y}"
                        );
                    }
                }
            }
            for (level, tile) in [
                (max_level + 1, [0, 0]),
                (255, [0, 0]),
                (max_level, [u32::MAX, 0]),
                (0, [w, 0]),
                (0, [0, h]),
                (0, [u32::MAX, u32::MAX]),
            ] {
                let refused = streamed.encode_level(&source, level, tile, &mut output, || false);
                assert!(refused.is_none());
            }
        }
    }

    #[test]
    fn cancellation_interrupts_reduction_before_visiting_the_whole_source() {
        let mut encoder = encoder();
        let source = Pixels::new(2048, 2048, vec![255; 2048 * 2048 * 4].into()).unwrap();
        let mut output = vec![0; TILE_ENCODED_BYTES];
        let mut rows = 0;
        assert!(
            encoder
                .encode_level(&source, 11, [0, 0], &mut output, || {
                    rows += 1;
                    rows == 20
                })
                .is_none()
        );
        assert_eq!(rows, 20);
        assert!(
            encoder
                .encode_level(&source, 1, [3, 3], &mut output, || false)
                .is_some()
        );
    }

    #[test]
    fn objects_verify_in_any_split_and_decode_in_their_shape() {
        let mut encoder = encoder();
        let mut decoder = Decoder::new();
        let mut output = vec![0; TILE_ENCODED_BYTES];
        for (w, h) in [(1, 1), (1, 519), (513, 1), (256, 256), (513, 519)] {
            let gradient = (0..h).flat_map(|y| (0..w).flat_map(move |x| [x / 3, y / 3, 80, 255]));
            let source = Pixels::new(w, h, gradient.map(|value| value as u8).collect()).unwrap();
            for y in 0..h.div_ceil(TILE_SIDE as u32) {
                for x in 0..w.div_ceil(TILE_SIDE as u32) {
                    let (shape, size) = encoder
                        .encode_level(&source, 0, [x, y], &mut output, || false)
                        .unwrap();
                    let object = &output[..size];
                    let mut verifier = TileVerifier::default();
                    assert!(verifier.begin(size, shape, object_root(object)));
                    for chunk in object.chunks(17) {
                        assert!(verifier.update(chunk));
                    }
                    assert!(verifier.finish());
                    let mut shown = vec![0; shape.bytes()];
                    assert!(decoder.decode(object, &mut shown));
                    let pixels = expected(&source, x, y, shape);
                    let close = pixels.iter().zip(&shown).all(|(a, b)| a.abs_diff(*b) <= 12);
                    assert!(close, "{w}x{h}, tile {x},{y}");
                }
            }
        }
    }
}
