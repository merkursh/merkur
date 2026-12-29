//! Objects back to pixels.

use crate::entropy::{Model, Reader};
use crate::plan::{Plan, Start};
use crate::state::State;
use crate::walk::walk;
use crate::{Form, HEADER_BYTES, START, header};

/// Decodes tiles, reusing its memory from one to the next.
pub struct Decoder {
    start: Start,
    model: Model,
    state: State,
}

impl Default for Decoder {
    fn default() -> Self {
        Self::new()
    }
}

impl Decoder {
    pub fn new() -> Self {
        let start = Start::load(START);
        Self {
            model: start.model.clone(),
            start,
            state: State::new(),
        }
    }

    /// Decodes an object into tightly packed RGBA rows with straight alpha. `rgba` must
    /// have exactly the size the object's [`header`] implies. Returns whether the object
    /// is sound; `rgba` holds nothing worth showing when it is not.
    pub fn decode(&mut self, object: &[u8], rgba: &mut [u8]) -> bool {
        self.read(object, rgba).is_some()
    }

    fn read(&mut self, object: &[u8], rgba: &mut [u8]) -> Option<()> {
        let header = header(object)?;
        let (width, height) = (header.width(), header.height());
        if rgba.len() != width * height * 4 {
            return None;
        }
        let body = &object[HEADER_BYTES..];
        if header.form == Form::Plain {
            if body.len() != rgba.len() {
                return None;
            }
            rgba.copy_from_slice(body);
            return Some(());
        }
        let (plan, body) = Plan::load(&self.start.weights, body)?;
        self.model.copy_from(&self.start.model);
        let mut reader = Reader::new(&mut self.model, body)?;
        self.state.begin(width, height, header.form == Form::Alpha);
        walk(&mut reader, &mut self.state, &plan, 0..height);
        if !reader.finished() {
            return None;
        }
        for (y, out) in rgba.chunks_exact_mut(width * 4).enumerate() {
            self.state.show(y, out);
        }
        Some(())
    }

    /// Wipes every trace of the last tile, for a holder that keeps no image longer than
    /// it needs it.
    pub fn wipe(&mut self) {
        self.model.copy_from(&self.start.model);
        self.state.wipe();
    }
}

#[cfg(test)]
#[expect(clippy::cast_possible_truncation, reason = "a pattern that wraps")]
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
