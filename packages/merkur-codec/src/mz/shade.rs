//! Cells that each bring a colour of their own: a picture, a gradient, noise. Every value is one
//! look into an adaptive table of sixteen, and nothing is searched, so a screen of them has a
//! bounded cost.
//!
//! A colour is told as its difference, channel by channel, from what the cells around it or the
//! screen before suggest, whichever did best lately.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    clippy::indexing_slicing,
    reason = "channels are bytes, sizes are small, and every table is as long as what indexes it"
)]

use super::arena::{Arena, LINE};
use super::predict::{Io, PROB_BITS};
use super::screen::{Item, WRITTEN};

/// Symbols of a table.
pub(super) const SYMBOLS: usize = 2 * LINE;
/// Where each symbol starts, of `2^15`. The first starts at zero and keeps the count instead.
pub(super) type Table = [i16; SYMBOLS];

const TOP: i32 = 1 << PROB_BITS;
/// The least a symbol is ever given: more than the rounding of a step can take from it.
const FLOOR: i32 = 40;
/// Steps a table takes at once from what it began with, then ever smaller ones.
const RATES: [u32; 8] = [2, 3, 3, 4, 4, 4, 4, 5];
/// The most a table counts.
const COUNTED: i16 = 64;
/// What a symbol moves its table towards: every other at its least.
static TOWARDS: [Table; SYMBOLS] = {
    let mut towards = [[0; SYMBOLS]; SYMBOLS];
    let mut symbol = 0;
    while symbol < SYMBOLS {
        let mut at = 1;
        while at < SYMBOLS {
            towards[symbol][at] = if at > symbol {
                TOP - (SYMBOLS - at) as i32 * FLOOR
            } else {
                at as i32 * FLOOR
            } as i16;
            at += 1;
        }
        symbol += 1;
    }
    towards
};

/// How far a colour is told from its guess, by symbol: from where, and in how many even bits.
const RANGES: [(u32, u32); SYMBOLS] = [
    (0, 0),
    (1, 0),
    (2, 0),
    (3, 0),
    (4, 0),
    (5, 0),
    (6, 0),
    (7, 0),
    (8, 2),
    (12, 2),
    (16, 3),
    (24, 4),
    (40, 5),
    (72, 6),
    (136, 6),
    (200, 6),
];
/// How much the differences around a channel come to, on a scale of that many.
const ACTIVITIES: usize = 12;
const GUESSES: usize = 6;

/// Tables, by what they are of: a channel's difference by how much there was lately; what a cell
/// keeps of the one before; the two halves of a character.
const DIFFERENCES: usize = 0;
const KINDS: usize = 2 * 3 * ACTIVITIES;
const HIGHS: usize = KINDS + 3;
const CLASSES: usize = 9;
const LOWS: usize = HIGHS + CLASSES;
const TABLES: usize = LOWS + 8 * CLASSES;
/// After the tables: how each guess did lately, and the differences, by ground.
const STATE: usize = TABLES * LINE;
const STATE_WORDS: usize = GUESSES + 3;
/// Words of the arena all of it takes.
pub(super) const WORDS: usize = STATE + 2 * STATE_WORDS;

const SAME_STYLE: usize = 0;
const NEW_COLOURS: usize = 1;
const NEW_SHAPE: usize = 2;
const LAST_BLOCK: usize = 8;
const OTHER_BLOCK: usize = 9;

const LOWER_HALF: u32 = 0x2584;

/// Every table as its place suggests, before a session says otherwise.
pub(super) fn begin(words: &mut [u32]) {
    let mut fill = |table: usize, weights: [u32; SYMBOLS]| {
        let sum: u32 = weights.iter().sum();
        let mut starts = [0u32; SYMBOLS];
        let spare = (TOP - FLOOR * SYMBOLS as i32) as u32;
        let mut below = 0;
        for at in 0..SYMBOLS {
            starts[at] = below * spare / sum + at as u32 * FLOOR as u32;
            below += weights[at];
        }
        for at in 0..LINE {
            words[table * LINE + at] = starts[2 * at] | starts[2 * at + 1] << 16;
        }
    };
    for table in 0..KINDS {
        // Differences about as large as those around.
        let around = [1, 2, 3, 4, 6, 8, 12, 20, 40, 80, 160, 255][table % ACTIVITIES];
        fill(
            table,
            std::array::from_fn(|symbol| {
                let (from, bits) = RANGES[symbol];
                (4096 << bits) * around / ((from + around) * (from + around)) + 1
            }),
        );
    }
    for table in KINDS..HIGHS {
        fill(
            table,
            std::array::from_fn(|kind| [4, 8, 1, 0].get(kind).copied().unwrap_or(0)),
        );
    }
    for table in HIGHS..TABLES {
        fill(table, [1; SYMBOLS]);
    }
}

const fn size_of(difference: u32) -> u32 {
    32 - difference.leading_zeros()
}

#[inline(always)]
fn learn(table: &mut Table, symbol: usize) {
    let count = table[0];
    let rate = RATES[(count >> 3 & 7) as usize];
    for (start, to) in table.iter_mut().zip(&TOWARDS[symbol & (SYMBOLS - 1)]) {
        *start += (to - *start) >> rate;
    }
    table[0] = (count + 1).min(COUNTED - 1);
}

/// Tell `symbol` by the table at `at`, a line of the arena, which learns it.
#[inline(always)]
fn tell<I: Io>(arena: &mut Arena, io: &mut I, at: usize, symbol: usize) -> usize {
    arena.take(at);
    let line = arena.line_mut(at);
    let mut table = table_of(line);
    let symbol = io.symbol(&table, symbol);
    learn(&mut table, symbol);
    *line = std::array::from_fn(|at| {
        u32::from(table[2 * at] as u16) | u32::from(table[2 * at + 1] as u16) << 16
    });
    symbol
}

#[inline(always)]
fn table_of(line: &[u32; LINE]) -> Table {
    std::array::from_fn(|at| (line[at / 2] >> (at % 2 * 16)) as i16)
}

type Channels = [i32; 3];

/// Green, red and blue: the first says most of the others.
#[inline(always)]
const fn channels(colour: u32) -> Channels {
    [
        (colour >> 8 & 255) as i32,
        (colour >> 16 & 255) as i32,
        (colour & 255) as i32,
    ]
}

/// What the cells of one ground came to, while a streak lasts.
struct Ground {
    /// How far each guess was off lately.
    off: [u32; GUESSES],
    /// How far the guess taken was, by channel.
    lately: [u32; 3],
    /// The left neighbour's colour, and what stood over it and in its place before.
    left: Channels,
    above_left: Channels,
    old_left: Channels,
}

/// What a cell's colour may be like.
#[derive(Clone, Copy)]
struct Around {
    above: Option<u32>,
    old: Option<u32>,
}

impl Ground {
    fn load(arena: &Arena, base: usize, ground: usize, left: u32) -> Self {
        let at = base + STATE + ground * STATE_WORDS;
        let left = channels(left);
        Self {
            off: std::array::from_fn(|by| arena.get(at + by)),
            lately: std::array::from_fn(|by| arena.get(at + GUESSES + by)),
            left,
            above_left: left,
            old_left: left,
        }
    }

    fn store(&self, arena: &mut Arena, base: usize, ground: usize) {
        let at = base + STATE + ground * STATE_WORDS;
        for (by, &word) in self.off.iter().chain(&self.lately).enumerate() {
            arena.set(at + by, word);
        }
    }

    #[inline(always)]
    fn tell<I: Io>(
        &mut self,
        arena: &mut Arena,
        io: &mut I,
        tables: usize,
        around: Around,
        first: bool,
        given: u32,
    ) -> u32 {
        let left = self.left;
        let above = around.above.map_or(left, channels);
        let old = around.old.map_or(left, channels);
        let (above_left, old_left) = if first {
            (above, old)
        } else {
            (self.above_left, self.old_left)
        };
        let guess = |of: &dyn Fn(usize) -> i32| -> Channels { std::array::from_fn(of) };
        let guesses: [Channels; GUESSES] = [
            left,
            above,
            guess(&|at| (left[at] + above[at] - above_left[at]).clamp(0, 255)),
            guess(&|at| (left[at] + above[at]) >> 1),
            old,
            guess(&|at| (left[at] + old[at] - old_left[at]).clamp(0, 255)),
        ];
        let mut best = 0;
        for at in 1..GUESSES {
            if self.off[at] < self.off[best] {
                best = at;
            }
        }
        let guess = guesses[best];
        let given = channels(given);
        let mut told = [0; 3];
        let mut before = 0;
        for at in 0..3 {
            let around = (self.lately[at] + 2 * before) / 4;
            let activity = (size_of(around) as usize).min(ACTIVITIES - 1);
            let by = (given[at] - guess[at]) as i8;
            let folded = ((i32::from(by) << 1) ^ (i32::from(by) >> 7)) as u32 & 255;
            let within = |range: &&(u32, u32)| range.0 <= folded;
            let symbol = RANGES.iter().filter(within).count() - 1;
            let table = tables + (at * ACTIVITIES + activity) * LINE;
            let symbol = tell(arena, io, table, symbol);
            let (from, bits) = RANGES[symbol];
            let folded = from + io.flat(bits, folded.wrapping_sub(from) & ((1 << bits) - 1));
            let by = (folded >> 1).cast_signed() ^ -((folded & 1).cast_signed());
            told[at] = (guess[at] + by) & 255;
            before = by.unsigned_abs();
            self.lately[at] = (self.lately[at] * 3 + before * 8) / 4;
        }
        for (off, guess) in self.off.iter_mut().zip(&guesses) {
            let by: u32 = (0..3).map(|at| (guess[at] - told[at]).unsigned_abs()).sum();
            *off = *off - (*off >> 3) + by.min(255);
        }
        (self.left, self.above_left, self.old_left) = (told, above, old);
        (told[1] << 16 | told[0] << 8 | told[2]) as u32
    }
}

/// What a streak of cells is told against.
pub(super) struct Shades {
    base: usize,
    grounds: [Ground; 2],
    first: bool,
    last: Item,
    kind: usize,
    /// The block of the last character past ASCII.
    block: u32,
}

const fn class_of(cp: u32) -> usize {
    super::walk::class_of(cp) as usize
}

const fn colour_of(word: u32) -> Option<u32> {
    if word & WRITTEN != 0 {
        Some(word & 0xff_ffff)
    } else {
        None
    }
}

impl Shades {
    /// A streak that follows `last`, with what is kept of streaks at `base` of the arena.
    pub(super) fn new(arena: &Arena, base: usize, last: Item) -> Self {
        Self {
            base,
            grounds: [
                Ground::load(arena, base, 0, last.fg),
                Ground::load(arena, base, 1, last.bg),
            ],
            first: true,
            last,
            kind: NEW_COLOURS,
            block: if last.cp >= 128 { last.cp >> 7 } else { 0x4b },
        }
    }

    pub(super) fn end(&self, arena: &mut Arena) {
        for (at, ground) in self.grounds.iter().enumerate() {
            ground.store(arena, self.base, at);
        }
    }

    /// The next cell, below `above` and in the place of `old`; `alike` when all of the streak has
    /// the character and the shape of the cell before it.
    #[inline(always)]
    pub(super) fn cell<I: Io>(
        &mut self,
        arena: &mut Arena,
        io: &mut I,
        alike: bool,
        given: &Item,
        above: Option<Item>,
        old: Option<Item>,
    ) -> Item {
        const SHAPE: u32 = 0xff << 24;
        let mut item = Item {
            run: 1,
            ..self.last
        };
        let mut coloured = true;
        if !alike {
            let kind = if given.style() == self.last.style() {
                SAME_STYLE
            } else if (given.fg ^ self.last.fg) & SHAPE == 0
                && (given.bg ^ self.last.bg) & SHAPE == 0
            {
                NEW_COLOURS
            } else {
                NEW_SHAPE
            };
            let kind = tell(arena, io, self.base + (KINDS + self.kind) * LINE, kind);
            self.kind = kind.min(NEW_SHAPE);
            if self.kind == NEW_SHAPE {
                let shape = io.flat(7, given.fg >> 24 << 1 | given.bg >> 24);
                item.fg = shape >> 1 << 24;
                item.bg = (shape & 1) << 24;
            }
            coloured = self.kind != SAME_STYLE;
            item.cp = self.character(arena, io, given.cp);
        }
        if coloured {
            let base = self.base;
            // A half block shows two cells, one over the other.
            let lower = item.cp == LOWER_HALF;
            let both = item.fg & item.bg & WRITTEN != 0;
            let mut upper = None;
            for ground in if lower { [1, 0] } else { [0, 1] } {
                let of = |item: Item| if ground == 0 { item.fg } else { item.bg };
                let other = |item: Item| if ground == 0 { item.bg } else { item.fg };
                if of(item) & WRITTEN == 0 {
                    continue;
                }
                let around = Around {
                    above: match upper {
                        Some(upper) => Some(upper),
                        None if both => {
                            above.and_then(|item| colour_of(other(item)).or(colour_of(of(item))))
                        }
                        None => above.and_then(|item| colour_of(of(item))),
                    },
                    old: old.and_then(|item| colour_of(of(item))),
                };
                let colour = self.grounds[ground].tell(
                    arena,
                    io,
                    base + ground * 3 * ACTIVITIES * LINE + DIFFERENCES,
                    around,
                    self.first,
                    of(*given) & 0xff_ffff,
                );
                upper = Some(colour);
                let word = if ground == 0 {
                    &mut item.fg
                } else {
                    &mut item.bg
                };
                *word = *word & SHAPE | colour;
            }
        }
        self.first = false;
        self.last = item;
        item
    }

    #[inline(always)]
    fn character<I: Io>(&mut self, arena: &mut Arena, io: &mut I, given: u32) -> u32 {
        let class = class_of(self.last.cp);
        let high = if given < 128 {
            (given >> 4) as usize
        } else if given >> 7 == self.block {
            LAST_BLOCK
        } else {
            OTHER_BLOCK
        };
        let high = tell(arena, io, self.base + (HIGHS + class) * LINE, high);
        if high < LAST_BLOCK {
            let low = self.base + (LOWS + high * CLASSES + class) * LINE;
            return (high as u32) << 4 | tell(arena, io, low, (given & 15) as usize) as u32;
        }
        if high > LAST_BLOCK {
            self.block = io.flat(14, given >> 7);
        }
        self.block << 7 | io.flat(7, given & 127)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// However a table is taught, every symbol keeps a place in it.
    #[test]
    fn a_table_keeps_a_place_for_every_symbol() {
        let mut words = vec![0; WORDS];
        begin(&mut words);
        let mut state = 1u32;
        for line in words[..STATE].as_chunks::<LINE>().0 {
            let mut table = table_of(line);
            for step in 0..4000 {
                state = state.wrapping_mul(0x9e37_79b1).wrapping_add(0x7f4a_7c15);
                let symbol = if step % 1000 < 700 {
                    step as usize / 1000 * 5
                } else {
                    state as usize >> 28
                };
                learn(&mut table, symbol);
                assert!(table[1] > 0 && i32::from(table[SYMBOLS - 1]) < TOP);
                assert!(
                    table[1..].windows(2).all(|pair| pair[0] < pair[1]),
                    "{table:?}"
                );
            }
        }
    }
}
