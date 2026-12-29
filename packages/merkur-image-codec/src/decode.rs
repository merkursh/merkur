//! Objects back to pixels.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "a channel is clamped to a byte first, and alpha is coded as one"
)]

use crate::entropy::{Model, Reader};
use crate::state::{
    BLOCKS, FLAT, FULL_CHROMA, HALF_CHROMA, HALF_STRIDE, LUMA, PIXELS, STRIDE, State,
};
use crate::syntax::{Superblock, code_superblock};
use crate::{Form, HEADER_BYTES, header, start_model};

/// Decodes tiles, reusing its memory from one to the next.
pub struct Decoder {
    start: Model,
    model: Model,
    state: State,
    superblock: Box<Superblock>,
}

impl Default for Decoder {
    fn default() -> Self {
        Self::new()
    }
}

impl Decoder {
    pub fn new() -> Self {
        let start = start_model();
        Self {
            model: start.clone(),
            start,
            state: State::new(),
            superblock: Box::new(Superblock::NONE),
        }
    }

    /// Decodes an object into tightly packed RGBA rows with straight alpha. `rgba` must
    /// have exactly the size the object's [`header`] implies. Returns whether the object
    /// is sound; `rgba` holds nothing worth showing when it is not.
    pub fn decode(&mut self, object: &[u8], rgba: &mut [u8]) -> bool {
        let Some(header) = header(object) else {
            return false;
        };
        let (width, height) = (header.width(), header.height());
        if rgba.len() != width * height * 4 {
            return false;
        }
        let body = &object[HEADER_BYTES..];
        if header.form == Form::Plain {
            if body.len() != rgba.len() {
                return false;
            }
            rgba.copy_from_slice(body);
            return true;
        }
        self.model.copy_from(&self.start);
        self.state.begin(width, height, header.form == Form::Alpha);
        let mut reader = Reader::new(&mut self.model, body);
        for y in (0..self.state.height).step_by(32) {
            for x in (0..self.state.width).step_by(32) {
                code_superblock(&mut self.state, &mut reader, x, y, &mut self.superblock);
            }
        }
        if !reader.finished() || self.state.damaged {
            return false;
        }
        show(&self.state, width, rgba);
        true
    }

    /// Wipes every trace of the last tile, for a holder that keeps no image longer than
    /// it needs it.
    pub fn wipe(&mut self) {
        self.model.copy_from(&self.start);
        self.state.wipe();
        *self.superblock = Superblock::NONE;
    }
}

/// Writes a finished tile as RGBA. Half-resolution chroma is interpolated; blocks coded
/// pixel by pixel appear as they were coded.
fn show(state: &State, width: usize, rgba: &mut [u8]) {
    // A chroma sample, less its middle, in sixteenths.
    let mut chroma = [[0i32; STRIDE]; 2];
    let columns = state.width / 2;
    let blocks = state.width / 16;
    for (y, out) in rgba.chunks_exact_mut(width * 4).enumerate() {
        let near = y / 2;
        let far = if y % 2 == 1 {
            (near + 1).min(state.height / 2 - 1)
        } else {
            near.saturating_sub(1)
        };
        let row = y / 16 * BLOCKS;
        for (channel, chroma) in chroma.iter_mut().enumerate() {
            let plane = &state.planes[HALF_CHROMA + channel];
            let near = &plane[near * HALF_STRIDE..][..columns];
            let far = &plane[far * HALF_STRIDE..][..columns];
            // Quarters, with the outermost samples repeated once past the edges.
            let mut line = [0i32; HALF_STRIDE + 2];
            for ((line, near), far) in line[1..].iter_mut().zip(near).zip(far) {
                *line = i32::from(3 * near + far - 4 * 128);
            }
            line[0] = line[1];
            line[columns + 1] = line[columns];
            let pairs = chroma.as_chunks_mut::<2>().0[..columns].iter_mut();
            for (pair, near) in pairs.zip(line.windows(3)) {
                *pair = [3 * near[1] + near[0], 3 * near[1] + near[2]];
            }
            for block in (0..blocks).filter(|block| state.sharp[row + block]) {
                let from = &state.planes[FULL_CHROMA + channel][y * STRIDE + block * 16..];
                for (out, from) in chroma[block * 16..][..16].iter_mut().zip(from) {
                    *out = i32::from(from - 128) * 16;
                }
            }
        }
        let luma = &state.planes[LUMA][y * STRIDE..][..width];
        let [blue, red] = &chroma;
        let pixels = out.as_chunks_mut::<4>().0;
        for (((out, luma), blue), red) in pixels.iter_mut().zip(luma).zip(blue).zip(red) {
            // BT.601 weights in 65536ths.
            let luma = (i32::from(*luma) << 16) + (1 << 15);
            let channel = |value: i32| (value >> 16).clamp(0, 255) as u32;
            let colour = channel(luma + 5743 * red)
                | channel(luma - 1410 * blue - 2925 * red) << 8
                | channel(luma + 7258 * blue) << 16;
            *out = (colour | 255 << 24).to_le_bytes();
        }
        for block in 0..blocks {
            if !matches!(state.kinds[row + block], PIXELS | FLAT) {
                continue;
            }
            let from = &state.rgb[y * STRIDE + block * 16..][..16];
            let to = pixels[(block * 16).min(width)..].iter_mut();
            for (out, colour) in to.zip(from) {
                *out = (colour | 255 << 24).to_le_bytes();
            }
        }
        if state.has_alpha {
            for (out, alpha) in pixels.iter_mut().zip(&state.alpha[y * STRIDE..]) {
                out[3] = *alpha as u8;
                if *alpha == 0 {
                    *out = [0; 4];
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wipe_leaves_nothing_of_the_tile() {
        let rgba: Vec<u8> = (0..90 * 40u32)
            .flat_map(|i| [i as u8, (i / 90) as u8, (i * i) as u8, (i / 7) as u8])
            .collect();
        let mut object = vec![0; crate::MAX_OBJECT_BYTES];
        let length = crate::Encoder::new()
            .encode(90, 40, &rgba, &mut object, || false)
            .unwrap();
        let mut decoder = Decoder::new();
        let mut shown = vec![0; rgba.len()];
        // A sound object, and one that is refused after it was read.
        for length in [length, length - 1] {
            decoder.decode(&object[..length], &mut shown);
            assert!(!decoder.state.is_clear());
            decoder.wipe();
            assert!(decoder.state.is_clear());
        }
        assert!(decoder.decode(&object[..length], &mut shown));
    }
}
