//! What both ends know while they walk a tile.

use crate::predict::{Ahead, CHANNELS, Line, MARGIN, STRIDE, split};
use crate::{MAX_SIDE, MIN_SIDE};

/// Rows above the tile, for the neighbours of its first rows.
const ABOVE: usize = 2;
const PIXELS: usize = STRIDE * (MAX_SIDE + ABOVE);
const SLOT_BITS: u32 = 15;
/// What lies outside the tile.
const OUTSIDE: u32 = 0xff00_0000;
/// Colours a terminal shows often, so that the first use of one can be cheap.
const FIRST_COLOURS: [u32; 8] = [
    0xff00_0000,
    0xffff_ffff,
    0,
    0xff80_8080,
    0xff20_2020,
    0xffc0_c0c0,
    0xff40_4040,
    0xffe0_e0e0,
];

/// Colours by what surrounded them: the colour in the low 24 bits, and above it how often it
/// has been right since it took the slot, at most 7. An empty slot is zero.
type Slots = [u32; 1 << SLOT_BITS];

pub struct State {
    pub width: usize,
    pub height: usize,
    pub channels: usize,
    /// The tile, below [`ABOVE`] rows and between margins.
    pub pixels: Box<[u32]>,
    /// This row and the two above it.
    pub lines: [Box<Line>; 3],
    pub ahead: Box<Ahead>,
    /// By eight neighbours, and by four.
    pub slots: [Box<Slots>; 2],
    /// The last colours used, latest first.
    pub recent: [u32; 8],
    /// The colour that last had each green, as a slot.
    pub shades: Box<[u32; 256]>,
}

fn boxed<const LENGTH: usize>() -> Box<[u32; LENGTH]> {
    match vec![0; LENGTH].into_boxed_slice().try_into() {
        Ok(out) => out,
        Err(_) => unreachable!("it was made that long"),
    }
}

impl State {
    /// What the boxes hold.
    pub const BYTES: usize = PIXELS * 4
        + 3 * size_of::<Line>()
        + size_of::<Ahead>()
        + 2 * size_of::<Slots>()
        + size_of::<[u32; 256]>();

    pub fn new() -> Self {
        Self {
            width: MIN_SIDE,
            height: MIN_SIDE,
            channels: CHANNELS,
            pixels: vec![0; PIXELS].into_boxed_slice(),
            lines: std::array::from_fn(|_| Box::new(Line::EMPTY)),
            ahead: Box::new(Ahead::EMPTY),
            slots: [boxed(), boxed()],
            recent: [0; 8],
            shades: boxed(),
        }
    }

    /// Where the first pixel of a row is in `pixels`.
    #[inline(always)]
    pub const fn row(y: usize) -> usize {
        (y + ABOVE) * STRIDE + MARGIN
    }

    /// Takes a tile's pixels and gets ready to walk it. Returns whether it has alpha.
    pub fn take(&mut self, width: usize, height: usize, rgba: &[u8]) -> bool {
        let mut all = u32::MAX;
        for (y, from) in rgba.chunks_exact(width * 4).enumerate() {
            let row = &mut self.pixels[Self::row(y)..][..width];
            for (to, from) in row.iter_mut().zip(from.as_chunks().0) {
                let pixel = u32::from_le_bytes(*from);
                *to = if pixel >> 24 == 0 { 0 } else { pixel };
                all &= pixel;
            }
        }
        let alpha = all >> 24 != 255;
        self.begin(width, height, alpha);
        alpha
    }

    /// Writes row `y` as RGBA.
    #[inline(always)]
    pub fn show(&self, y: usize, out: &mut [u8]) {
        let row = &self.pixels[Self::row(y)..][..self.width];
        for (out, pixel) in out.as_chunks_mut().0.iter_mut().zip(row) {
            *out = pixel.to_le_bytes();
        }
    }

    /// Sets what a tile's first pixels are coded from. The tile's own pixels stay.
    pub fn begin(&mut self, width: usize, height: usize, alpha: bool) {
        (self.width, self.height) = (width, height);
        self.channels = if alpha { CHANNELS } else { CHANNELS - 1 };
        self.pixels[..Self::row(0)].fill(OUTSIDE);
        let outside = split(OUTSIDE);
        for line in &mut self.lines {
            for (row, value) in line.value.iter_mut().zip(outside) {
                row.fill(value);
            }
            line.error.as_flattened_mut().fill(0);
        }
        for slots in &mut self.slots {
            slots.fill(0);
        }
        self.recent = FIRST_COLOURS;
        self.shades.fill(0);
    }

    /// Repeats the outermost pixels of the row above `y` past its ends, and its first one
    /// left of `y` itself.
    pub fn extend(&mut self, y: usize) {
        let (width, above, row) = (self.width, Self::row(y - 1), Self::row(y));
        let (first, last) = (self.pixels[above], self.pixels[above + width - 1]);
        self.pixels[row - 2..row].fill(first);
        self.pixels[above + width..][..2].fill(last);
        let [line, above, _] = &mut self.lines;
        let rows = line.value.iter_mut().zip(&mut above.value);
        for (row, above) in rows.chain(line.error.iter_mut().zip(&mut above.error)) {
            let (first, last) = (above[MARGIN], above[MARGIN + width - 1]);
            row[MARGIN - 2..MARGIN].fill(first);
            above[MARGIN + width..][..2].fill(last);
        }
    }

    pub fn wipe(&mut self) {
        self.pixels.fill(0);
        for line in &mut self.lines {
            **line = Line::EMPTY;
        }
        *self.ahead = Ahead::EMPTY;
        for slots in &mut self.slots {
            slots.fill(0);
        }
        self.recent = [0; 8];
        self.shades.fill(0);
    }

    #[cfg(test)]
    pub fn is_clear(&self) -> bool {
        let numbers = self.pixels.iter().chain(&self.recent).chain(&*self.shades);
        numbers
            .chain(self.slots.iter().flat_map(|slots| slots.iter()))
            .all(|value| *value == 0)
            && self.lines.iter().all(|line| **line == Line::EMPTY)
            && *self.ahead == Ahead::EMPTY
    }
}

/// How often a slot's colour has been right.
#[inline(always)]
pub fn trust(slot: u32) -> u32 {
    slot >> 24 & 7
}

#[inline(always)]
pub fn colour(slot: u32) -> u32 {
    slot & 0xff_ffff | 0xff00_0000
}

/// The slot after `value` followed. A colour that was right often gives way only slowly.
#[inline(always)]
pub fn learn(slot: u32, value: u32) -> u32 {
    let value = value & 0xff_ffff;
    let trust = trust(slot);
    if trust > 0 && slot & 0xff_ffff == value {
        value | (trust + 1).min(7) << 24
    } else if trust >= 4 {
        slot & 0xff_ffff | 2 << 24
    } else {
        value | 1 << 24
    }
}

/// Which slot of each table belongs to the pixels around one.
#[inline(always)]
pub fn places([w, n, ne, nw, ww, nn, nww, nne]: [u32; 8]) -> [usize; 2] {
    let mix = |value: u32, factor: u32, turn: u32| {
        value
            .wrapping_add(0x5bd1_e995)
            .wrapping_mul(factor)
            .rotate_left(turn)
    };
    let near = mix(w, 0x9e37_79b1, 0)
        ^ mix(n, 0x85eb_ca77, 3)
        ^ mix(ne, 0xc2b2_ae3d, 7)
        ^ mix(nw, 0x27d4_eb2f, 11);
    let wide = near
        ^ mix(ww, 0x1656_67b1, 5)
        ^ mix(nn, 0xd3a2_646d, 9)
        ^ mix(nww, 0xfd70_46c5, 13)
        ^ mix(nne, 0xb55a_4f09, 17);
    let place = |hash: u32| (hash.wrapping_mul(0x9e37_79b1) >> (32 - SLOT_BITS)) as usize;
    [place(wide), place(near)]
}
