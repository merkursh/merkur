//! The browser's tile decoder, in a WASM memory apart from the terminal's and the session's.
//!
//! The session's own module has verified an object's commitment and shape before its bytes
//! reach this one. What leaves is what the compositor's texture holds: sRGB-encoded RGBA whose
//! colours are multiplied by their alpha.
use merkur_image_codec::{Decoder, Form, MAX_OBJECT_BYTES, header};
use wasm_bindgen::prelude::*;
use zeroize::Zeroize;

#[wasm_bindgen]
pub struct TileDecoder {
    decoder: Decoder,
    object: Box<[u8]>,
    pixels: Box<[u8]>,
    /// How much of `object` and `pixels` was written since the last wipe.
    used: (usize, usize),
}

#[wasm_bindgen]
impl TileDecoder {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            decoder: Decoder::new(),
            object: vec![0; MAX_OBJECT_BYTES].into_boxed_slice(),
            pixels: vec![0; merkur_image_codec::MAX_SIDE.pow(2) * 4].into_boxed_slice(),
            used: (0, 0),
        }
    }

    /// Where the caller writes an object.
    pub fn object_ptr(&self) -> *const u8 {
        self.object.as_ptr()
    }

    pub fn object_capacity(&self) -> usize {
        self.object.len()
    }

    /// Where `decode` leaves its pixels.
    pub fn pixels_ptr(&self) -> *const u8 {
        self.pixels.as_ptr()
    }

    /// Decodes the first `length` bytes written at `object_ptr` and returns how many bytes of
    /// pixels they hold, or zero for bytes that code no tile.
    pub fn decode(&mut self, length: usize) -> usize {
        let Some(object) = self.object.get(..length) else {
            return 0;
        };
        self.used.0 = self.used.0.max(length);
        let Some(header) = header(object) else {
            return 0;
        };
        let pixels = &mut self.pixels[..header.width() * header.height() * 4];
        self.used.1 = self.used.1.max(pixels.len());
        if !self.decoder.decode(object, pixels) {
            return 0;
        }
        if header.form() != Form::Opaque {
            premultiply(pixels);
        }
        pixels.len()
    }

    /// Wipes every tile since the last wipe.
    pub fn wipe(&mut self) {
        self.decoder.wipe();
        self.object[..self.used.0].zeroize();
        self.pixels[..self.used.1].zeroize();
        self.used = (0, 0);
    }
}

impl Default for TileDecoder {
    fn default() -> Self {
        Self::new()
    }
}

/// Multiplies every colour by its alpha, to the nearest of 255 steps.
fn premultiply(rgba: &mut [u8]) {
    for pixel in rgba.as_chunks_mut::<4>().0 {
        let alpha = u16::from(pixel[3]);
        for colour in &mut pixel[..3] {
            // Exact for every product of two bytes.
            let product = u16::from(*colour) * alpha + 128;
            *colour = ((product + (product >> 8)) >> 8) as u8;
        }
    }
}

#[cfg(test)]
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "patterns that wrap, and a rounded byte"
)]
mod tests {
    use super::*;

    #[test]
    fn multiplies_to_the_nearest_step() {
        for alpha in 0..=255u8 {
            let mut row: Vec<u8> = (0..=255u8).flat_map(|c| [c, c, c, alpha]).collect();
            premultiply(&mut row);
            for (colour, pixel) in row.as_chunks::<4>().0.iter().enumerate() {
                let exact = (colour as f64 * f64::from(alpha) / 255.0).round() as u8;
                assert_eq!(*pixel, [exact, exact, exact, alpha]);
            }
        }
    }

    #[test]
    fn a_tile_leaves_premultiplied_and_is_wiped() {
        let rgba: Vec<u8> = (0..40 * 25u32)
            .flat_map(|i| [i as u8, (i / 40 * 9) as u8, 200, (i % 40 * 6) as u8])
            .collect();
        let mut encoded = vec![0; MAX_OBJECT_BYTES];
        let length = merkur_image_codec::Encoder::new()
            .encode(40, 25, &rgba, &mut encoded, || false)
            .unwrap();
        let mut expected = vec![0; rgba.len()];
        assert!(Decoder::new().decode(&encoded[..length], &mut expected));
        premultiply(&mut expected);

        let mut owner = TileDecoder::new();
        owner.object[..length].copy_from_slice(&encoded[..length]);
        assert_eq!(owner.decode(length), rgba.len());
        assert_eq!(owner.pixels[..rgba.len()], expected);
        owner.wipe();
        assert!(
            owner
                .object
                .iter()
                .chain(&owner.pixels)
                .all(|byte| *byte == 0)
        );

        for length in [0, 1, 3, MAX_OBJECT_BYTES + 1] {
            assert_eq!(owner.decode(length), 0);
        }
        owner.object[..length - 1].copy_from_slice(&encoded[..length - 1]);
        assert_eq!(owner.decode(length - 1), 0);
    }
}
