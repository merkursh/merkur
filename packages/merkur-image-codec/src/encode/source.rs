//! The tile an encoder is working on, and what it can tell about it beforehand.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::too_many_lines,
    reason = "places in a tile are below 2^18, samples below 2^9, and the pyramid goes down and up in one pass"
)]

use crate::colour::{channel, from_rgb, pack};
use crate::state::{AREA, BLOCKS, HALF_AREA, HALF_STRIDE, STRIDE};

const TABLE_BITS: u32 = 15;
const NONE: u32 = u32::MAX;
/// Areas of a hidden-colour pyramid, from half resolution down to one pixel.
const PYRAMID: usize = AREA / 4 + AREA / 8;

/// What is known about one 16x16 block.
#[derive(Clone, Copy, Default)]
pub struct Facts {
    /// Mean deviation of its quarters' luma.
    pub activity: f32,
    /// How unevenly that activity is spread over the quarters.
    pub spread: f32,
    /// Squared error that half-resolution chroma alone causes, where it can be seen.
    pub chroma_loss: f32,
    /// How much more error the block's own detail hides.
    pub masking: f32,
    /// At most a handful of distinct colours: text, icons, pixel art, plots.
    pub few_colours: bool,
    /// Pixels that differ from both the one to the left and the one above.
    pub novel: u32,
    /// Too many distinct colours for pixel coding to stand a chance.
    pub many_colours: bool,
}

pub struct Source {
    pub rgb: Box<[u32]>,
    pub alpha: Box<[u8]>,
    pub luma: Box<[i16]>,
    pub half: [Box<[i16]>; 2],
    pub full: [Box<[i16]>; 2],
    pub facts: [Facts; BLOCKS * BLOCKS],
    /// Hash of the 8x8 area each position starts.
    hashes: Box<[u32]>,
    /// For each position, the one before it in reading order with the same table slot.
    previous: Box<[u32]>,
    newest: Box<[u32]>,
    pyramid: Box<[u32]>,
}

impl Source {
    /// Bytes of the allocations [`Source::new`] makes.
    pub const BYTES: usize = AREA * 4
        + AREA
        + AREA * 2
        + 2 * HALF_AREA * 2
        + 2 * AREA * 2
        + 2 * AREA * 4
        + (4 << TABLE_BITS)
        + PYRAMID * 4;

    pub fn new() -> Self {
        fn zeros<T: Clone + Default>(length: usize) -> Box<[T]> {
            vec![T::default(); length].into_boxed_slice()
        }
        Self {
            rgb: zeros(AREA),
            alpha: zeros(AREA),
            luma: zeros(AREA),
            half: [zeros(HALF_AREA), zeros(HALF_AREA)],
            full: [zeros(AREA), zeros(AREA)],
            facts: [Facts::default(); BLOCKS * BLOCKS],
            hashes: zeros(AREA),
            previous: zeros(AREA),
            newest: zeros(1 << TABLE_BITS),
            pyramid: zeros(PYRAMID),
        }
    }

    pub fn wipe(&mut self, height: usize) {
        let rows = height.next_multiple_of(16);
        let used = rows * STRIDE;
        self.rgb[..used].fill(0);
        self.alpha[..used].fill(0);
        self.luma[..used].fill(0);
        for plane in &mut self.half {
            plane[..rows / 2 * HALF_STRIDE].fill(0);
        }
        for plane in &mut self.full {
            plane[..used].fill(0);
        }
        self.hashes[..used].fill(0);
        self.previous[..used].fill(0);
        self.newest.fill(0);
        self.pyramid.fill(0);
        self.facts.fill(Facts::default());
    }

    #[cfg(test)]
    pub fn is_clear(&self) -> bool {
        let words = [
            &self.rgb,
            &self.newest,
            &self.pyramid,
            &self.hashes,
            &self.previous,
        ];
        let mut samples = [&self.luma].into_iter().chain(&self.half).chain(&self.full);
        words
            .iter()
            .all(|words| words.iter().all(|word| *word == 0))
            && samples.all(|samples| samples.iter().all(|sample| *sample == 0))
            && self.alpha.iter().all(|alpha| *alpha == 0)
            && self.facts.iter().all(|facts| facts.activity == 0.0)
    }

    /// Takes in a tile, repeating its last row and column up to whole blocks. Returns
    /// whether any of it is transparent.
    pub fn take(&mut self, width: usize, height: usize, rgba: &[u8]) -> bool {
        let (columns, rows) = (width.next_multiple_of(16), height.next_multiple_of(16));
        let mut all = 255;
        let pixels = rgba.as_chunks::<4>().0;
        for y in 0..rows {
            let from = &pixels[y.min(height - 1) * width..][..width];
            let at = y * STRIDE;
            let rgb = &mut self.rgb[at..at + columns];
            let alpha = &mut self.alpha[at..at + columns];
            for ((rgb, alpha), [r, g, b, a]) in rgb.iter_mut().zip(&mut *alpha).zip(from) {
                *rgb = u32::from_le_bytes([*r, *g, *b, 0]);
                *alpha = *a;
                all &= *a;
            }
            let (colour, opacity) = (rgb[width - 1], alpha[width - 1]);
            rgb[width..].fill(colour);
            alpha[width..].fill(opacity);
        }
        let has_alpha = all != 255;
        if has_alpha {
            self.fill_hidden(columns, rows);
        }
        for y in 0..rows {
            let row = y * STRIDE..y * STRIDE + columns;
            let [blue, red] = &mut self.full;
            let colours = self.rgb[row.clone()].iter();
            let luma = self.luma[row.clone()].iter_mut();
            let chroma = blue[row.clone()].iter_mut().zip(&mut red[row]);
            for ((colour, luma), (blue, red)) in colours.zip(luma).zip(chroma) {
                [*luma, *blue, *red] = from_rgb(*colour).map(|sample| sample as i16);
            }
        }
        self.facts.fill(Facts::default());
        self.halve_chroma(columns, rows);
        for y in (0..rows).step_by(16) {
            for x in (0..columns).step_by(16) {
                self.examine(x, y);
            }
        }
        self.index(columns, rows);
        has_alpha
    }

    fn halve_chroma(&mut self, columns: usize, rows: usize) {
        // A smaller difference between neighbouring pixels' colours is not noticed.
        const VISIBLE: i32 = 20;
        for channel in 0..2 {
            for y in 0..rows / 2 {
                let from = &self.full[channel][2 * y * STRIDE..][..2 * STRIDE];
                let (above, below) = from.split_at(STRIDE);
                let to = &mut self.half[channel][y * HALF_STRIDE..][..columns / 2];
                let mut lost = [0; HALF_STRIDE];
                for (x, (to, lost)) in to.iter_mut().zip(&mut lost).enumerate() {
                    let four = [
                        above[2 * x],
                        above[2 * x + 1],
                        below[2 * x],
                        below[2 * x + 1],
                    ];
                    let mean = (four.iter().sum::<i16>() + 2) >> 2;
                    *to = mean;
                    *lost = four
                        .map(|sample| {
                            let error = i32::from(sample - mean);
                            if error.abs() > VISIBLE {
                                error * error
                            } else {
                                0
                            }
                        })
                        .iter()
                        .sum::<i32>();
                }
                let facts = &mut self.facts[y / 8 * BLOCKS..];
                for (facts, lost) in facts.iter_mut().zip(lost[..columns / 2].chunks(8)) {
                    facts.chroma_loss += lost.iter().sum::<i32>() as f32;
                }
            }
        }
    }

    fn examine(&mut self, x: usize, y: usize) {
        let deviations = [0, 1, 2, 3].map(|quarter| {
            let at = (y + quarter / 2 * 8) * STRIDE + x + quarter % 2 * 8;
            let (mut sum, mut squares) = (0, 0);
            for row in 0..8 {
                for sample in &self.luma[at + row * STRIDE..][..8] {
                    let sample = i32::from(*sample);
                    sum += sample;
                    squares += sample * sample;
                }
            }
            let variance = (squares as f32 - (sum * sum) as f32 / 64.0) / 64.0;
            variance.max(0.0).sqrt()
        });
        // Half the block's pixels, in a checkerboard of pairs, hashed into 256 bins.
        let mut bins = [0u64; 4];
        for row in (0..16).step_by(2) {
            let from = &self.rgb[(y + row) * STRIDE + x..][..16];
            for column in (row / 2 % 2..16).step_by(2) {
                let bin = from[column].wrapping_mul(0x9e37_79b1) >> 24;
                bins[bin as usize / 64] |= 1 << (bin % 64);
            }
        }
        let mut novel = 0;
        for row in y..y + 16 {
            let from = &self.rgb[row * STRIDE..][..STRIDE];
            let above = &self.rgb[row.saturating_sub(1) * STRIDE..][..STRIDE];
            let mut left = [from[x.saturating_sub(1)]; 16];
            left[1..].copy_from_slice(&from[x..x + 15]);
            let from: &[u32; 16] = from[x..].first_chunk().expect("a block row");
            let above: &[u32; 16] = above[x..].first_chunk().expect("a block row");
            for i in 0..16 {
                novel += u32::from(from[i] != left[i]) & u32::from(from[i] != above[i]);
            }
        }
        let colours: u32 = bins.iter().map(|bins| bins.count_ones()).sum();
        let activity = deviations.iter().sum::<f32>() / 4.0;
        let facts = &mut self.facts[y / 16 * BLOCKS + x / 16];
        facts.activity = activity;
        facts.spread = unevenness(deviations);
        // Detail hides error: 60 and 0.45 fitted to SSIMULACRA 2 on the training tiles.
        facts.masking = ((activity * activity + 60.0) / 160.0).powf(0.45);
        facts.novel = novel;
        facts.few_colours = colours < 12;
        facts.many_colours = colours > 28;
    }

    /// Finds, for every position, where 8x8 surroundings of the same coarse luma appeared
    /// before. Equal areas are among them, and so are ones that only look alike.
    fn index(&mut self, columns: usize, rows: usize) {
        // An area's hash is built by doubling: two samples, four, eight across, then down.
        const ACROSS: [(usize, u32); 3] = [(1, 5), (2, 11), (4, 19)];
        const DOWN: [(usize, u32); 3] = [(1, 7), (2, 13), (4, 23)];
        let join = |hash: &mut u32, next: u32, turn: u32| {
            *hash = (*hash ^ next.rotate_left(turn)).wrapping_add(next);
        };
        let (last_column, last_row) = (columns - 7, rows - 7);
        let hashes = &mut self.hashes;
        for y in 0..rows {
            let row = y * STRIDE..y * STRIDE + columns;
            let hashes = &mut hashes[row.clone()];
            for (hash, luma) in hashes.iter_mut().zip(&self.luma[row]) {
                *hash = ((*luma as u32 + 8) >> 4 ^ 0x5bd1_e995).wrapping_mul(0x85eb_ca77);
            }
            let mut from = [0; STRIDE + 4];
            for (reach, turn) in ACROSS {
                from[..columns].copy_from_slice(hashes);
                for (hash, next) in hashes.iter_mut().zip(&from[reach..]) {
                    join(hash, *next, turn);
                }
            }
        }
        for (reach, turn) in DOWN {
            for y in 0..rows - reach {
                let (row, next) = hashes[y * STRIDE..].split_at_mut(reach * STRIDE);
                for (hash, next) in row[..last_column].iter_mut().zip(next) {
                    join(hash, *next, turn);
                }
            }
        }
        self.newest.fill(NONE);
        let mut above = [0; STRIDE];
        for y in 0..last_row {
            let hashes = &hashes[y * STRIDE..][..last_column];
            let previous = &mut self.previous[y * STRIDE..][..last_column];
            // Inside a uniform area every position is alike; its corner stands for all of it.
            if y > 0 && above[..last_column] == *hashes {
                previous.fill(NONE);
                continue;
            }
            let mut beside = 0;
            for (x, (previous, hash)) in previous.iter_mut().zip(hashes).enumerate() {
                if *hash == beside || y > 0 && above[x] == *hash {
                    *previous = NONE;
                    continue;
                }
                beside = *hash;
                let slot = hash.wrapping_mul(0x9e37_79b1) >> (32 - TABLE_BITS);
                let at = (y * STRIDE + x) as u32;
                *previous = std::mem::replace(&mut self.newest[slot as usize], at);
            }
            above[..last_column].copy_from_slice(hashes);
        }
    }

    pub fn chroma<const SHARP: bool>(&self, channel: usize) -> &[i16] {
        if SHARP {
            &self.full[channel]
        } else {
            &self.half[channel]
        }
    }

    /// Positions before `at` whose 8x8 surroundings look the same, nearest first, with
    /// how many steps of the chain led there.
    pub fn alike(&self, at: usize) -> impl Iterator<Item = (usize, usize)> {
        /// Budget: table slots are shared, so a chain can be long and lead nowhere.
        const STEPS: usize = 12;
        let (previous, hashes) = (&self.previous, &self.hashes);
        let next = move |at: usize| Some(previous[at]).filter(|at| *at != NONE);
        std::iter::successors(next(at), move |at| next(*at as usize))
            .take(STEPS)
            .map(|at| at as usize)
            .enumerate()
            .filter(move |(_, other)| hashes[*other] == hashes[at])
    }

    /// Replaces the colour of fully transparent pixels, which nobody sees, with a smooth
    /// spread of the visible colours around them, which costs nothing to code. Averages
    /// visible colours down a pyramid, then interpolates back up into the gaps.
    fn fill_hidden(&mut self, columns: usize, rows: usize) {
        const VISIBLE: u32 = 0xff << 24;
        for y in 0..rows {
            let row = y * STRIDE..y * STRIDE + columns;
            for (colour, alpha) in self.rgb[row.clone()].iter_mut().zip(&self.alpha[row]) {
                *colour = if *alpha > 0 { *colour | VISIBLE } else { 0 };
            }
        }
        // Level 0 is `rgb`; the rest lie one after another in `pyramid`.
        #[derive(Clone, Copy)]
        struct Level {
            columns: usize,
            rows: usize,
            stride: usize,
            start: usize,
        }
        let mut levels = [Level {
            columns,
            rows,
            stride: STRIDE,
            start: 0,
        }; 10];
        let mut top = 0;
        while levels[top].columns.max(levels[top].rows) > 1 {
            let below = levels[top];
            let start = if top == 0 {
                0
            } else {
                below.start + below.stride * below.rows
            };
            top += 1;
            let level = Level {
                columns: below.columns.div_ceil(2),
                rows: below.rows.div_ceil(2),
                stride: below.columns.div_ceil(2),
                start,
            };
            levels[top] = level;
            let (done, rest) = self.pyramid.split_at_mut(start);
            let from = if top == 1 {
                &self.rgb[..]
            } else {
                &done[below.start..]
            };
            for y in 0..level.rows {
                for x in 0..level.columns {
                    let (mut sums, mut seen) = ([0; 3], 0);
                    for y in 2 * y..(2 * y + 2).min(below.rows) {
                        for x in 2 * x..(2 * x + 2).min(below.columns) {
                            let colour = from[y * below.stride + x];
                            if colour >= VISIBLE {
                                seen += 1;
                                for (index, sum) in sums.iter_mut().enumerate() {
                                    *sum += channel(colour, index);
                                }
                            }
                        }
                    }
                    rest[y * level.stride + x] = if seen > 0 {
                        pack(sums.map(|sum| (sum + seen / 2) / seen)) | VISIBLE
                    } else {
                        0
                    };
                }
            }
        }
        for index in (0..top).rev() {
            let (level, above) = (levels[index], levels[index + 1]);
            let (done, coarse) = self.pyramid.split_at_mut(above.start);
            let to = if index == 0 {
                &mut self.rgb[..]
            } else {
                &mut done[level.start..]
            };
            for y in 0..level.rows {
                for x in 0..level.columns {
                    let colour = &mut to[y * level.stride + x];
                    if *colour >= VISIBLE {
                        continue;
                    }
                    let beside = |at: usize, limit: usize| {
                        if at % 2 == 1 {
                            (at / 2 + 1).min(limit - 1)
                        } else {
                            (at / 2).saturating_sub(1)
                        }
                    };
                    let (across, down) = (beside(x, above.columns), beside(y, above.rows));
                    let at = |x: usize, y: usize| coarse[y * above.stride + x];
                    let four = [
                        (9, at(x / 2, y / 2)),
                        (3, at(across, y / 2)),
                        (3, at(x / 2, down)),
                        (1, at(across, down)),
                    ];
                    let mix = [0, 1, 2].map(|index| {
                        let sum: i32 = four
                            .iter()
                            .map(|(weight, colour)| weight * channel(*colour, index))
                            .sum();
                        (sum + 8) >> 4
                    });
                    *colour = pack(mix) | VISIBLE;
                }
            }
        }
        for y in 0..rows {
            for colour in &mut self.rgb[y * STRIDE..][..columns] {
                *colour &= !VISIBLE;
            }
        }
    }
}

/// The ratio of the largest to the smallest of four activities; 2 keeps noise in dark or
/// flat areas from counting as detail.
pub fn unevenness(activities: [f32; 4]) -> f32 {
    let largest = activities.into_iter().fold(0.0, f32::max);
    let smallest = activities.into_iter().fold(f32::INFINITY, f32::min);
    (largest + 2.0) / (smallest + 2.0)
}
