//! What both ends know while a tile is coded: the samples finished so far and what the
//! contexts look at. Blocks are 16 pixels, cells 8. A tile is padded to whole blocks.

use crate::history::History;

/// Resource bound: the widest padded tile, 258 pixels in 17 blocks.
pub const STRIDE: usize = 272;
pub const AREA: usize = STRIDE * STRIDE;
pub const HALF_STRIDE: usize = STRIDE / 2;
pub const HALF_AREA: usize = HALF_STRIDE * HALF_STRIDE;
pub const CELLS: usize = STRIDE / 8;
pub const BLOCKS: usize = STRIDE / 16;

/// Planes of [`State::planes`]. Chroma exists at half resolution always, and at full
/// resolution in the cells `full_chroma` marks.
pub const LUMA: usize = 0;
pub const HALF_CHROMA: usize = 1;
pub const FULL_CHROMA: usize = 3;
pub const ALPHA: usize = 5;

/// How a block is coded. The values are symbols of the format.
pub const TRANSFORM_16: u8 = 0;
pub const TRANSFORM_8: u8 = 1;
/// Pixel by pixel, in RGB.
pub const PIXELS: u8 = 2;
/// One colour, the one beside it.
pub const FLAT: u8 = 3;
/// A finished 16x16 area of this tile, plus a transformed difference.
pub const COPY: u8 = 4;
/// Part of a 32x32 transform. Never coded as a kind: the superblock says it.
pub const WHOLE: u8 = 5;
const NO_BLOCK: u8 = 6;

/// A block's alpha. The values are symbols of the format.
pub const CLEAR: u8 = 0;
pub const OPAQUE: u8 = 1;
pub const ALPHA_PIXELS: u8 = 2;
/// Transformed: soft gradients, whose fully clear and fully opaque pixels survive.
pub const ALPHA_TRANSFORM: u8 = 3;
const NO_ALPHA: u8 = 4;

/// The prediction mode recorded for a block that has none.
pub const NO_MODE: u8 = 11;

/// An offset up and to the left, in pixels.
pub type Vector = [i16; 2];
const START_VECTORS: [Vector; 4] = [[0, 16], [16, 0], [0, 32], [32, 0]];

pub struct State {
    /// The padded tile's extent.
    pub width: usize,
    pub height: usize,
    pub planes: [Box<[i16]>; 6],
    /// Packed RGB, valid in the cells `has_rgb` marks: only pixel coding reads it.
    pub rgb: Box<[u32]>,
    pub alpha: Box<[u32]>,
    pub has_alpha: bool,
    has_rgb: [bool; CELLS * CELLS],
    full_chroma: [bool; CELLS * CELLS],
    done: [bool; CELLS * CELLS],
    modes: [u8; CELLS * CELLS],
    energy: [[u8; CELLS * CELLS]; 3],
    pub kinds: [u8; BLOCKS * BLOCKS],
    pub alpha_kinds: [u8; BLOCKS * BLOCKS],
    /// Blocks whose chroma is coded at full resolution.
    pub sharp: [bool; BLOCKS * BLOCKS],
    pub colours: History,
    pub alphas: History,
    pub vectors: [Vector; 4],
    pub strength: u8,
    /// A reader met something no writer says.
    pub damaged: bool,
    /// Magnitudes of the coefficients coded so far in one block, with a zero margin.
    pub magnitudes: [u8; 34 * 35],
}

const fn cell(x: usize, y: usize) -> usize {
    y / 8 * CELLS + x / 8
}

pub const fn block(x: usize, y: usize) -> usize {
    y / 16 * BLOCKS + x / 16
}

fn put<T: Copy>(map: &mut [T; CELLS * CELLS], x: usize, y: usize, side: usize, value: T) {
    for row in y / 8..(y + side) / 8 {
        map[row * CELLS + x / 8..][..side / 8].fill(value);
    }
}

impl State {
    /// The luma shown in a 16x16 block.
    pub fn luma_block(&self, x: usize, y: usize) -> [[i16; 16]; 16] {
        std::array::from_fn(|row| {
            *self.planes[LUMA][(y + row) * STRIDE + x..]
                .first_chunk()
                .expect("a block row")
        })
    }

    /// Shows a 16x16 block of luma.
    pub fn show_luma_block(&mut self, x: usize, y: usize, luma: &[[i16; 16]; 16]) {
        for (row, luma) in luma.iter().enumerate() {
            self.planes[LUMA][(y + row) * STRIDE + x..][..16].copy_from_slice(luma);
        }
    }

    /// Bytes of the allocations [`State::new`] makes.
    pub const BYTES: usize = (4 * AREA + 2 * HALF_AREA) * 2 + 2 * AREA * 4 + 2 * History::BYTES;

    pub fn new() -> Self {
        let plane = |area: usize| vec![0; area].into_boxed_slice();
        Self {
            width: 0,
            height: 0,
            planes: [AREA, HALF_AREA, HALF_AREA, AREA, AREA, AREA].map(plane),
            rgb: vec![0; AREA].into_boxed_slice(),
            alpha: vec![0; AREA].into_boxed_slice(),
            has_alpha: false,
            has_rgb: [false; CELLS * CELLS],
            full_chroma: [false; CELLS * CELLS],
            done: [false; CELLS * CELLS],
            modes: [0; CELLS * CELLS],
            energy: [[0; CELLS * CELLS]; 3],
            kinds: [0; BLOCKS * BLOCKS],
            alpha_kinds: [0; BLOCKS * BLOCKS],
            sharp: [false; BLOCKS * BLOCKS],
            colours: History::new(),
            alphas: History::new(),
            vectors: START_VECTORS,
            strength: crate::tables::MIDDLE_STRENGTH,
            damaged: false,
            magnitudes: [0; 34 * 35],
        }
    }

    /// Starts a tile. Samples are left alone: nothing reads one no block has finished.
    pub fn begin(&mut self, width: usize, height: usize, has_alpha: bool) {
        self.width = width.next_multiple_of(16);
        self.height = height.next_multiple_of(16);
        self.has_alpha = has_alpha;
        self.has_rgb.fill(false);
        self.full_chroma.fill(false);
        self.done.fill(false);
        self.sharp.fill(false);
        self.colours.begin(crate::history::START_COLOURS);
        if has_alpha {
            self.alphas.begin(crate::history::START_ALPHAS);
        }
        self.vectors = START_VECTORS;
        self.strength = crate::tables::MIDDLE_STRENGTH;
        self.damaged = false;
    }

    /// Wipes every sample of the last tile.
    pub fn wipe(&mut self) {
        for (index, plane) in self.planes.iter_mut().enumerate() {
            let half = (HALF_CHROMA..FULL_CHROMA).contains(&index);
            let used = if half {
                self.height / 2 * HALF_STRIDE
            } else {
                self.height * STRIDE
            };
            plane[..used].fill(0);
        }
        self.rgb[..self.height * STRIDE].fill(0);
        self.alpha[..self.height * STRIDE].fill(0);
        self.colours.wipe();
        self.alphas.wipe();
        self.magnitudes.fill(0);
        (self.width, self.height) = (0, 0);
    }

    #[cfg(test)]
    pub fn is_clear(&self) -> bool {
        self.planes
            .iter()
            .all(|plane| plane.iter().all(|v| *v == 0))
            && self.rgb.iter().chain(&self.alpha).all(|v| *v == 0)
            && self.colours.is_clear()
            && self.alphas.is_clear()
    }

    /// The origins of a superblock's blocks that lie inside the tile, in coding order.
    pub fn blocks(
        &self,
        x: usize,
        y: usize,
    ) -> impl Iterator<Item = (usize, usize, usize)> + use<> {
        let (width, height) = (self.width, self.height);
        (0..4)
            .map(move |i| (i, x + (i & 1) * 16, y + (i >> 1) * 16))
            .filter(move |(_, x, y)| *x < width && *y < height)
    }

    /// Whether a whole 32x32 superblock lies inside the tile.
    pub fn fits_whole(&self, x: usize, y: usize) -> bool {
        x + 32 <= self.width && y + 32 <= self.height
    }

    #[inline(always)]
    pub fn is_done(&self, x: usize, y: usize) -> bool {
        x < STRIDE && y < STRIDE && self.done[cell(x, y)]
    }

    pub fn mark(&mut self, x: usize, y: usize, side: usize, done: bool) {
        put(&mut self.done, x, y, side, done);
    }

    pub fn set_mode(&mut self, x: usize, y: usize, side: usize, mode: u8) {
        put(&mut self.modes, x, y, side, mode);
    }

    pub fn set_energy(&mut self, plane: usize, x: usize, y: usize, side: usize, energy: u8) {
        put(&mut self.energy[plane], x, y, side, energy);
    }

    /// Context for how many coefficients a block has: what its neighbours had.
    pub fn energy_context(&self, plane: usize, x: usize, y: usize) -> usize {
        let at = |x, y| usize::from(self.energy[plane][cell(x, y)]);
        match (x > 0, y > 0) {
            (true, true) => (at(x - 1, y) + at(x, y - 1)).div_ceil(2),
            (true, false) => at(x - 1, y),
            (false, true) => at(x, y - 1),
            (false, false) => 7,
        }
    }

    pub fn mode_context(&self, x: usize, y: usize) -> usize {
        // Undirected, horizontal, vertical, diagonal.
        const CLASS: [usize; 12] = [0, 0, 0, 1, 2, 3, 1, 1, 3, 2, 2, 0];
        let above = if y > 0 {
            CLASS[usize::from(self.modes[cell(x, y - 1)])]
        } else {
            0
        };
        let left = if x > 0 {
            CLASS[usize::from(self.modes[cell(x - 1, y)])]
        } else {
            0
        };
        above * 4 + left
    }

    /// The values a per-block map holds to the left and above, or `outside`.
    fn beside<T: Copy>(map: &[T], x: usize, y: usize, outside: T) -> [T; 2] {
        let at = block(x, y);
        [
            if x > 0 { map[at - 1] } else { outside },
            if y > 0 { map[at - BLOCKS] } else { outside },
        ]
    }

    pub fn kind_context(&self, x: usize, y: usize) -> usize {
        let [left, above] = Self::beside(&self.kinds, x, y, NO_BLOCK);
        usize::from(left) * 7 + usize::from(above)
    }

    pub fn whole_context(&self, x: usize, y: usize) -> usize {
        let beside = Self::beside(&self.kinds, x, y, NO_BLOCK);
        beside.iter().filter(|kind| **kind == WHOLE).count()
    }

    pub fn sharp_context(&self, x: usize, y: usize) -> usize {
        let beside = Self::beside(&self.sharp, x, y, false);
        beside.iter().filter(|sharp| **sharp).count()
    }

    pub fn alpha_context(&self, x: usize, y: usize) -> usize {
        let [left, above] = Self::beside(&self.alpha_kinds, x, y, NO_ALPHA);
        usize::from(left) * 5 + usize::from(above)
    }

    pub fn strength_context(&self) -> usize {
        match self.strength {
            0..=3 => 0,
            4..=5 => 1,
            _ => 2,
        }
    }

    /// Ends a block. `exact` blocks hold valid RGB and full-resolution chroma.
    pub fn finish_block(&mut self, x: usize, y: usize, kind: u8) {
        let exact = kind == PIXELS || kind == FLAT;
        let at = block(x, y);
        put(&mut self.has_rgb, x, y, 16, exact);
        put(&mut self.full_chroma, x, y, 16, exact || self.sharp[at]);
        self.kinds[at] = kind;
        self.mark(x, y, 16, true);
    }

    fn fill_cell_chroma(&mut self, x: usize, y: usize) {
        if std::mem::replace(&mut self.full_chroma[cell(x, y)], true) {
            return;
        }
        let (half, full) = self.planes.split_at_mut(FULL_CHROMA);
        for channel in 0..2 {
            for row in 0..8 {
                let from = (y + row) / 2 * HALF_STRIDE + x / 2;
                let from = &half[HALF_CHROMA + channel][from..from + 4];
                let to = (y + row) * STRIDE + x;
                let to = full[channel][to..to + 8].as_chunks_mut::<2>().0;
                for (pair, value) in to.iter_mut().zip(from) {
                    *pair = [*value; 2];
                }
            }
        }
    }

    /// Makes full-resolution chroma valid in the finished cells of a rectangle.
    pub fn need_chroma(&mut self, x: usize, y: usize, width: usize, height: usize) {
        for y in (y / 8 * 8..(y + height).min(STRIDE)).step_by(8) {
            for x in (x / 8 * 8..(x + width).min(STRIDE)).step_by(8) {
                if self.done[cell(x, y)] {
                    self.fill_cell_chroma(x, y);
                }
            }
        }
    }

    /// Makes full-resolution chroma valid where the prediction of a 16x16 block at
    /// `(x, y)` reads it.
    pub fn need_chroma_edges(&mut self, x: usize, y: usize) {
        if y > 0 {
            let left = x.saturating_sub(8);
            self.need_chroma(left, y - 8, x + 32 - left, 8);
        }
        if x > 0 {
            self.need_chroma(x - 8, y, 8, 32);
        }
    }

    fn fill_cell_rgb(&mut self, x: usize, y: usize) {
        if !self.is_done(x, y) || std::mem::replace(&mut self.has_rgb[cell(x, y)], true) {
            return;
        }
        self.fill_cell_chroma(x, y);
        for row in y..y + 8 {
            let at = row * STRIDE + x;
            let [luma, blue, red] = [LUMA, FULL_CHROMA, FULL_CHROMA + 1].map(|plane| {
                *self.planes[plane][at..]
                    .first_chunk::<8>()
                    .expect("a cell row")
            });
            for (i, out) in self.rgb[at..at + 8].iter_mut().enumerate() {
                *out = crate::colour::to_rgb([luma[i], blue[i], red[i]]);
            }
        }
    }

    /// Makes RGB valid where the pixels of a 16x16 block at `(x, y)` look.
    pub fn need_rgb_edges(&mut self, x: usize, y: usize) {
        if y > 0 {
            if x > 0 {
                self.fill_cell_rgb(x - 8, y - 8);
            }
            for x in [x, x + 8, x + 16] {
                self.fill_cell_rgb(x, y - 8);
            }
        }
        if x > 0 {
            self.fill_cell_rgb(x - 8, y);
            self.fill_cell_rgb(x - 8, y + 8);
        }
    }

    /// Derives a 16x16 block's half-resolution chroma from its full-resolution chroma.
    pub fn halve_chroma(&mut self, x: usize, y: usize) {
        let (half, full) = self.planes.split_at_mut(FULL_CHROMA);
        for channel in 0..2 {
            for row in 0..8 {
                let from = &full[channel][(y + 2 * row) * STRIDE + x..];
                let above: &[i16; 16] = from.first_chunk().expect("a block row");
                let below: &[i16; 16] = from[STRIDE..].first_chunk().expect("a block row");
                let to = (y / 2 + row) * HALF_STRIDE + x / 2;
                let to: &mut [i16; 8] = half[HALF_CHROMA + channel][to..]
                    .first_chunk_mut()
                    .expect("a block row");
                for i in 0..8 {
                    to[i] = (above[2 * i] + above[2 * i + 1] + below[2 * i] + below[2 * i + 1] + 2)
                        >> 2;
                }
            }
        }
    }

    /// Whether the format can say `vector` and the 16x16 area it points at lies wholly in
    /// finished cells.
    pub fn can_copy(&self, x: usize, y: usize, [left, up]: Vector) -> bool {
        if left < -255 || up < 0 {
            return false;
        }
        let x = x.checked_add_signed(-isize::from(left));
        let y = y.checked_add_signed(-isize::from(up));
        let (Some(x), Some(y)) = (x, y) else {
            return false;
        };
        if x + 16 > self.width || y + 16 > self.height {
            return false;
        }
        [y, y + 7, y + 15]
            .iter()
            .all(|y| [x, x + 7, x + 15].iter().all(|x| self.done[cell(*x, *y)]))
    }
}
