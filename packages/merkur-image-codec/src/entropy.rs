//! Adaptive 16-symbol models over a 32-bit range coder (rANS): 15-bit probabilities,
//! 16-bit renormalization. The decoder reads forwards, so the encoder records its choices
//! and writes them last to first.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    reason = "a probability is below 2^15, a symbol below 16, and the coder writes its low half on purpose"
)]

pub const SYMBOLS: usize = 16;
const PROBABILITY_BITS: u32 = 15;
const ONE: i32 = 1 << PROBABILITY_BITS;
const MASK: u32 = ONE as u32 - 1;
/// No symbol's probability falls below this, so every symbol stays codable.
const FLOOR: i32 = 8;
/// The coder's state at rest. A decoder that does not end here read a damaged object.
const REST: u32 = 1 << 16;

/// Cumulative probabilities: entry `s` is where symbol `s` starts, entry 0 is always 0.
#[derive(Clone, Copy)]
#[repr(align(32))]
struct Cumulative([u16; SYMBOLS]);

/// Where adaptation pulls each entry after symbol `s`.
static TARGETS: [[i16; SYMBOLS]; SYMBOLS] = {
    let mut out = [[0; SYMBOLS]; SYMBOLS];
    let mut symbol = 0;
    while symbol < SYMBOLS {
        let mut entry = 0;
        while entry < SYMBOLS {
            out[symbol][entry] = if entry > symbol {
                (ONE - (16 - entry as i32) * FLOOR - 1) as i16
            } else {
                (entry as i32 * FLOOR) as i16
            };
            entry += 1;
        }
        symbol += 1;
    }
    out
};

impl Cumulative {
    const FLAT: Self = {
        let mut out = [0; SYMBOLS];
        let mut entry = 0;
        while entry < SYMBOLS {
            out[entry] = (entry * 2048) as u16;
            entry += 1;
        }
        Self(out)
    };

    #[inline(always)]
    fn share(&self, symbol: usize) -> u32 {
        let end = if symbol == SYMBOLS - 1 {
            ONE as u32
        } else {
            u32::from(self.0[symbol + 1])
        };
        end - u32::from(self.0[symbol])
    }
}

/// Every context's probabilities, and how often each has been used: a context learns
/// quickly at first and settles.
#[derive(Clone)]
pub struct Model {
    tables: Box<[Cumulative]>,
    uses: Box<[u8]>,
}

pub struct Snapshot<const COUNT: usize> {
    tables: [Cumulative; COUNT],
    uses: [u8; COUNT],
}

/// Bytes one context takes in a stored start table.
const STORED_CONTEXT: usize = 2 * SYMBOLS + 1;

impl Model {
    pub const fn bytes(contexts: usize) -> usize {
        contexts * (size_of::<Cumulative>() + 1)
    }

    pub fn flat(contexts: usize) -> Self {
        Self {
            tables: vec![Cumulative::FLAT; contexts].into_boxed_slice(),
            uses: vec![0; contexts].into_boxed_slice(),
        }
    }

    /// Reads a table [`Model::store`] wrote.
    pub fn load(stored: &[u8], contexts: usize) -> Self {
        assert_eq!(stored.len(), contexts * STORED_CONTEXT, "start table size");
        let mut out = Self::flat(contexts);
        for ((table, uses), stored) in out
            .tables
            .iter_mut()
            .zip(&mut out.uses)
            .zip(stored.as_chunks::<STORED_CONTEXT>().0)
        {
            for (entry, bytes) in table.0.iter_mut().zip(stored.as_chunks::<2>().0) {
                *entry = u16::from_le_bytes(*bytes);
            }
            *uses = stored[STORED_CONTEXT - 1];
        }
        out
    }

    pub fn store(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.tables.len() * STORED_CONTEXT);
        for (table, uses) in self.tables.iter().zip(&self.uses) {
            out.extend(table.0.iter().flat_map(|entry| entry.to_le_bytes()));
            out.push(*uses);
        }
        out
    }

    /// Start probabilities from how often each symbol was coded over a training set.
    pub fn trained(counts: &[[u32; SYMBOLS]]) -> Self {
        let mut out = Self::flat(counts.len());
        for ((table, uses), counts) in out.tables.iter_mut().zip(&mut out.uses).zip(counts) {
            // A fiftieth of an observation each, so an unseen context starts flat.
            let weight = |count: u32| f64::from(count) + 0.02;
            let total: f64 = counts.iter().copied().map(weight).sum();
            let mut below = 0.0;
            for (symbol, entry) in table.0.iter_mut().enumerate() {
                let share = below / total * f64::from(ONE - 16 * FLOOR);
                *entry = (share as i32 + symbol as i32 * FLOOR) as u16;
                below += weight(counts[symbol]);
            }
            // A well-observed context starts settled.
            *uses = if total > 400.0 { 40 } else { 0 };
        }
        out
    }

    pub fn copy_from(&mut self, other: &Self) {
        self.tables.copy_from_slice(&other.tables);
        self.uses.copy_from_slice(&other.uses);
    }

    pub fn copy_range(&mut self, other: &Self, range: std::ops::Range<usize>) {
        self.tables[range.clone()].copy_from_slice(&other.tables[range.clone()]);
        self.uses[range.clone()].copy_from_slice(&other.uses[range]);
    }

    /// `COUNT` contexts from `first` on, to go back to.
    pub fn snapshot<const COUNT: usize>(&self, first: usize) -> Snapshot<COUNT> {
        Snapshot {
            tables: std::array::from_fn(|i| self.tables[first + i]),
            uses: std::array::from_fn(|i| self.uses[first + i]),
        }
    }

    pub fn restore<const COUNT: usize>(&mut self, first: usize, snapshot: &Snapshot<COUNT>) {
        self.tables[first..first + COUNT].copy_from_slice(&snapshot.tables);
        self.uses[first..first + COUNT].copy_from_slice(&snapshot.uses);
    }

    #[inline(always)]
    pub fn adapt(&mut self, context: usize, symbol: usize) {
        let uses = &mut self.uses[context];
        let rate = match *uses {
            0..8 => 4,
            8..40 => 5,
            _ => 6,
        };
        *uses += u8::from(*uses < 200);
        let targets = &TARGETS[symbol];
        let table = &mut self.tables[context].0;
        for entry in 0..SYMBOLS {
            let value = table[entry] as i16;
            table[entry] = value.wrapping_add(targets[entry].wrapping_sub(value) >> rate) as u16;
        }
        table[0] = 0;
    }

    /// The cost of a symbol in bits.
    #[inline(always)]
    pub fn bits(&self, context: usize, symbol: usize) -> f32 {
        bits(self.tables[context].share(symbol))
    }

    pub fn all_bits(&self, context: usize) -> [f32; SYMBOLS] {
        std::array::from_fn(|symbol| self.bits(context, symbol))
    }
}

/// `11 - log2(i)`, for shares in sixteenths.
static LOG: [f32; 2049] = {
    let mut out = [0.0; 2049];
    out[0] = 12.0;
    let mut i = 1;
    while i < 2049 {
        let mut x = i as f64;
        let mut log = 0.0;
        while x >= 2.0 {
            x /= 2.0;
            log += 1.0;
        }
        let (mut bit, mut turn) = (0.5, 0);
        while turn < 16 {
            x *= x;
            if x >= 2.0 {
                x /= 2.0;
                log += bit;
            }
            bit /= 2.0;
            turn += 1;
        }
        out[i] = (11.0 - log) as f32;
        i += 1;
    }
    out
};

#[inline(always)]
fn bits(share: u32) -> f32 {
    let large = u32::from(share >= 512);
    let at = (share >> (4 * large)) as usize;
    LOG[at.min(2048)] + 4.0 * (1 - large) as f32
}

/// One walk over an object's syntax: writing it, reading it, pricing it, or only
/// replaying its effect on the state. `symbol` and `raw` take the value to code and
/// return the value coded, which is what a reader finds.
pub trait Coder {
    /// The values come from the object, not from the caller.
    const READS: bool;
    /// The walk must rebuild samples; otherwise the planes already hold them.
    const REBUILDS: bool = true;

    fn symbol(&mut self, context: usize, symbol: usize) -> usize;
    /// `count` equally likely bits, at most 15.
    fn raw(&mut self, value: u32, count: u32) -> u32;

    /// An unbounded value in Elias-gamma form.
    #[inline(never)]
    fn unbounded(&mut self, value: u32) -> u32 {
        let value = value.wrapping_add(1);
        let mut length = 0;
        if Self::READS {
            while length < 20 && self.raw(0, 1) == 0 {
                length += 1;
            }
        } else {
            let zeros = 31 - value.leading_zeros();
            while length < zeros {
                self.raw(0, 1);
                length += 1;
            }
            self.raw(1, 1);
        }
        let low = if length > 15 {
            let high = self.raw(value >> 15 & ((1 << (length - 15)) - 1), length - 15);
            high << 15 | self.raw(value & 0x7fff, 15)
        } else {
            self.raw(value & ((1 << length) - 1), length)
        };
        (1 << length | low) - 1
    }
}

/// Symbol counts by context, for training a start table.
pub type Counts = Vec<[u32; SYMBOLS]>;

/// Recorded choices, each a start in the high half and a share in the low half. A full
/// record drops the rest and says so: the object is then too long to be worth keeping.
pub struct Record {
    choices: Vec<u32>,
    overflowed: bool,
}

impl Record {
    pub fn new(capacity: usize) -> Self {
        Self {
            choices: Vec::with_capacity(capacity),
            overflowed: false,
        }
    }

    pub fn clear(&mut self) {
        self.choices.clear();
        self.overflowed = false;
    }

    /// Wipes every choice recorded since the last wipe; they describe the image.
    pub fn wipe(&mut self) {
        self.choices.fill(0);
        self.clear();
    }

    #[inline(always)]
    fn push(&mut self, start: u32, share: u32) {
        if self.choices.len() < self.choices.capacity() {
            self.choices.push(start << 16 | share);
        } else {
            self.overflowed = true;
        }
    }

    /// Writes the coded choices at the front of `out`, clears what that took beyond them,
    /// and returns their length, or `None` when they do not fit.
    pub fn write(&self, out: &mut [u8]) -> Option<usize> {
        if self.overflowed {
            return None;
        }
        let mut at = out.len();
        let mut state = REST;
        for choice in self.choices.iter().rev() {
            let (start, share) = (choice >> 16, choice & 0xffff);
            if state >> 17 >= share {
                at = at.checked_sub(2)?;
                out[at..at + 2].copy_from_slice(&(state as u16).to_be_bytes());
                state >>= 16;
            }
            state = ((state / share) << PROBABILITY_BITS) + state % share + start;
        }
        at = at.checked_sub(4)?;
        out[at..at + 4].copy_from_slice(&state.to_be_bytes());
        let length = out.len() - at;
        out.copy_within(at.., 0);
        out[at.max(length)..].fill(0);
        Some(length)
    }
}

pub struct Writer<'a> {
    pub model: &'a mut Model,
    pub record: &'a mut Record,
    pub counts: Option<&'a mut Counts>,
}

impl Coder for Writer<'_> {
    const READS: bool = false;
    const REBUILDS: bool = false;

    #[inline(always)]
    fn symbol(&mut self, context: usize, symbol: usize) -> usize {
        let table = &self.model.tables[context];
        self.record
            .push(u32::from(table.0[symbol]), table.share(symbol));
        self.model.adapt(context, symbol);
        if let Some(counts) = &mut self.counts {
            counts[context][symbol] += 1;
        }
        symbol
    }

    #[inline(always)]
    fn raw(&mut self, value: u32, count: u32) -> u32 {
        if count > 0 {
            let share = 1 << (PROBABILITY_BITS - count);
            self.record.push(value * share, share);
        }
        value
    }
}

/// Replays a block's effect on the coding state, with its samples already in place.
pub struct Replay;

impl Coder for Replay {
    const READS: bool = false;
    const REBUILDS: bool = false;
    #[inline(always)]
    fn symbol(&mut self, _: usize, symbol: usize) -> usize {
        symbol
    }
    #[inline(always)]
    fn raw(&mut self, value: u32, _: u32) -> u32 {
        value
    }
}

/// Replays a block and rebuilds its samples.
pub struct Rebuild;

impl Coder for Rebuild {
    const READS: bool = false;
    #[inline(always)]
    fn symbol(&mut self, _: usize, symbol: usize) -> usize {
        symbol
    }
    #[inline(always)]
    fn raw(&mut self, value: u32, _: u32) -> u32 {
        value
    }
}

/// Adds up what a walk would cost under a model that adapts as it goes.
pub struct Price<'a> {
    pub model: &'a mut Model,
    pub bits: f32,
}

impl Coder for Price<'_> {
    const READS: bool = false;
    #[inline(always)]
    fn symbol(&mut self, context: usize, symbol: usize) -> usize {
        self.bits += self.model.bits(context, symbol);
        self.model.adapt(context, symbol);
        symbol
    }
    #[inline(always)]
    fn raw(&mut self, value: u32, count: u32) -> u32 {
        self.bits += count as f32;
        value
    }
}

pub struct Reader<'a> {
    model: &'a mut Model,
    state: u32,
    bytes: &'a [u8],
    /// The object ended before its last symbol.
    short: bool,
}

impl<'a> Reader<'a> {
    pub fn new(model: &'a mut Model, bytes: &'a [u8]) -> Self {
        let mut reader = Self {
            model,
            state: 0,
            bytes,
            short: false,
        };
        reader.state = reader.word() << 16;
        reader.state |= reader.word();
        reader
    }

    /// Whether the object held exactly the symbols that were read.
    pub fn finished(&self) -> bool {
        !self.short && self.bytes.is_empty() && self.state == REST
    }

    #[inline(always)]
    fn word(&mut self) -> u32 {
        if let Some((word, rest)) = self.bytes.split_first_chunk::<2>() {
            self.bytes = rest;
            u32::from(u16::from_be_bytes(*word))
        } else {
            self.short = true;
            0
        }
    }

    #[inline(always)]
    fn advance(&mut self, start: u32, share: u32) {
        // A damaged object can leave the state anywhere; it may not overflow.
        self.state = share
            .wrapping_mul(self.state >> PROBABILITY_BITS)
            .wrapping_add(self.state & MASK)
            .wrapping_sub(start);
        if self.state < REST {
            self.state = self.state << 16 | self.word();
        }
    }
}

impl Coder for Reader<'_> {
    const READS: bool = true;

    #[inline(always)]
    fn symbol(&mut self, context: usize, _: usize) -> usize {
        let place = (self.state & MASK) as i16;
        let table = &self.model.tables[context];
        let mut starts = 0i16;
        for entry in table.0 {
            starts += i16::from(entry as i16 <= place);
        }
        let symbol = (starts - 1) as usize % SYMBOLS;
        let (start, share) = (u32::from(table.0[symbol]), table.share(symbol));
        self.advance(start, share);
        self.model.adapt(context, symbol);
        symbol
    }

    #[inline(always)]
    fn raw(&mut self, _: u32, count: u32) -> u32 {
        if count == 0 {
            return 0;
        }
        let value = (self.state & MASK) >> (PROBABILITY_BITS - count);
        let share = 1 << (PROBABILITY_BITS - count);
        self.advance(value * share, share);
        value
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mixed_walk_reads_back_and_ends_at_rest() {
        let mut model = Model::flat(3);
        let mut record = Record::new(1 << 18);
        let mut writer = Writer {
            model: &mut model,
            record: &mut record,
            counts: None,
        };
        let values: Vec<u32> = (0..4000u32)
            .map(|i| i.wrapping_mul(0x9E37_79B1) >> 7)
            .collect();
        for value in &values {
            writer.symbol(*value as usize % 3, *value as usize % 5);
            writer.raw(value & 0x7ff, 11);
            writer.unbounded(value >> 9 & 0xf_ffff);
        }
        let mut out = vec![0; 1 << 16];
        let length = record.write(&mut out).unwrap();
        for (bytes, whole) in [
            (&out[..length], true),
            (&out[..length - 2], false),
            (&out[..length + 1], false),
        ] {
            let mut model = Model::flat(3);
            let mut reader = Reader::new(&mut model, bytes);
            let mut same = true;
            for value in &values {
                same &= reader.symbol(*value as usize % 3, 0) == *value as usize % 5;
                same &= reader.raw(0, 11) == value & 0x7ff;
                same &= reader.unbounded(0) == value >> 9 & 0xf_ffff;
            }
            assert_eq!(same && reader.finished(), whole);
        }
        // Neither a full record nor a short output yields a truncated object.
        assert!(record.write(&mut out[..length - 1]).is_none());
        let mut small = Record::new(1);
        small.push(0, 1);
        small.push(0, 1);
        assert!(small.write(&mut out).is_none());
    }

    #[test]
    fn start_tables_store_exactly() {
        let mut counts = vec![[0; SYMBOLS]; 2];
        counts[1][3] = 900;
        counts[1][15] = 100;
        let model = Model::trained(&counts);
        let stored = model.store();
        assert_eq!(Model::load(&stored, 2).store(), stored);
        assert!(model.bits(1, 3) < 0.2 && model.bits(1, 15) < 3.6);
        assert!((0..SYMBOLS).all(|symbol| (model.bits(0, symbol) - 4.0).abs() < 0.1));
    }
}
