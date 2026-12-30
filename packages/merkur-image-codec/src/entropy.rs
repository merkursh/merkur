//! Adaptive 16-symbol models over a 32-bit range coder (rANS): 15-bit probabilities,
//! 16-bit renormalization. The decoder reads forwards, so the encoder records its symbols
//! and writes them last to first. Bits that no model could predict skip the coder.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    reason = "a probability is below 2^15, a symbol below 16, and the coder writes its low half on purpose"
)]

use std::hint::select_unpredictable;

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

    #[inline(always)]
    pub fn adapt(&mut self, context: usize, symbol: usize) {
        let uses = &mut self.uses[context];
        let rate = match *uses {
            0..8 => 4,
            8..40 => 5,
            40..200 => 6,
            _ => 7,
        };
        *uses += u8::from(*uses < 200);
        let targets = &TARGETS[symbol];
        let table = &mut self.tables[context].0;
        // Into an array of its own: updated in place, this is not always vectorized.
        let mut next = [0; SYMBOLS];
        for entry in 0..SYMBOLS {
            let value = table[entry] as i16;
            next[entry] = value.wrapping_add(targets[entry].wrapping_sub(value) >> rate) as u16;
        }
        *table = next;
    }
}

/// One walk over a tile's pixels, writing them or reading them. Both take the value to code
/// and return the value coded, which is what a reader finds.
pub trait Coder {
    /// The values come from the object, not from the caller.
    const READS: bool;

    fn symbol(&mut self, context: usize, symbol: usize) -> usize;
    /// `count` equally likely bits. One pixel may take [`Self::refill`]'s 56.
    fn raw(&mut self, value: u32, count: u32) -> u32;
    /// Called before each pixel that may have raw bits.
    #[inline(always)]
    fn refill(&mut self) {}
}

/// Symbol counts by context, for training a start table.
pub type Counts = Vec<[u32; SYMBOLS]>;

/// Recorded symbols, each a start in the high half and a share in the low half.
pub struct Record(Vec<u32>);

impl Record {
    pub fn new(capacity: usize) -> Self {
        Self(Vec::with_capacity(capacity))
    }

    pub fn clear(&mut self) {
        self.0.clear();
    }

    /// Wipes every symbol recorded since the last wipe; they describe the image.
    pub fn wipe(&mut self) {
        self.0.fill(0);
        self.0.clear();
    }

    #[cfg(test)]
    pub fn is_clear(&self) -> bool {
        self.0.is_empty()
    }

    /// Writes the coded symbols at the front of `out`, clears what that took beyond them,
    /// and returns their length, or `None` when they do not fit.
    pub fn write(&self, out: &mut [u8]) -> Option<usize> {
        let mut at = out.len();
        let mut state = REST;
        for choice in self.0.iter().rev() {
            let (start, share) = (choice >> 16, choice & 0xffff);
            // Whether a word is due is close to random, so both outcomes are computed.
            let due = state >> 17 >= share;
            let to = at.checked_sub(2)?;
            out[to..at].copy_from_slice(&(state as u16).to_be_bytes());
            at = select_unpredictable(due, to, at);
            state = select_unpredictable(due, state >> 16, state);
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

/// Raw bits, which an object holds behind its symbols, last byte first: the reader takes
/// symbols from the front and these from the end.
pub struct Bits {
    bytes: Vec<u8>,
    held: u64,
    count: u32,
}

impl Bits {
    pub fn new(capacity: usize) -> Self {
        Self {
            bytes: Vec::with_capacity(capacity),
            held: 0,
            count: 0,
        }
    }

    pub fn clear(&mut self) {
        self.bytes.clear();
        (self.held, self.count) = (0, 0);
    }

    pub fn wipe(&mut self) {
        self.bytes.fill(0);
        self.clear();
    }

    #[cfg(test)]
    pub fn is_clear(&self) -> bool {
        self.bytes.is_empty() && self.held == 0
    }

    #[inline(always)]
    fn push(&mut self, value: u32, count: u32) {
        self.held |= u64::from(value) << self.count;
        self.count += count;
        if self.count >= 32 {
            self.bytes
                .extend_from_slice(&(self.held as u32).to_le_bytes());
            self.held >>= 32;
            self.count -= 32;
        }
    }

    /// Writes the bits at the front of `out` and returns their length, or `None` when they
    /// do not fit.
    pub fn write(&self, out: &mut [u8]) -> Option<usize> {
        let held = &self.held.to_le_bytes()[..self.count.div_ceil(8) as usize];
        let length = self.bytes.len() + held.len();
        let bytes = held.iter().rev().chain(self.bytes.iter().rev());
        for (out, byte) in out.get_mut(..length)?.iter_mut().zip(bytes) {
            *out = *byte;
        }
        Some(length)
    }
}

pub struct Writer<'a> {
    pub model: &'a mut Model,
    pub record: &'a mut Record,
    pub bits: &'a mut Bits,
    pub counts: Option<&'a mut Counts>,
}

impl Coder for Writer<'_> {
    const READS: bool = false;

    #[inline(always)]
    fn symbol(&mut self, context: usize, symbol: usize) -> usize {
        let table = &self.model.tables[context];
        let start = u32::from(table.0[symbol]);
        self.record.0.push(start << 16 | table.share(symbol));
        self.model.adapt(context, symbol);
        if let Some(counts) = &mut self.counts {
            counts[context][symbol] += 1;
        }
        symbol
    }

    #[inline(always)]
    fn raw(&mut self, value: u32, count: u32) -> u32 {
        self.bits.push(value, count);
        value
    }
}

pub struct Reader<'a> {
    model: &'a mut Model,
    bytes: &'a [u8],
    state: u32,
    /// Where the next word of symbols starts.
    front: usize,
    /// Where the raw bits taken so far start. Below zero in a damaged object, whose missing
    /// bytes read as zeros.
    back: isize,
    held: u64,
    count: u32,
}

impl<'a> Reader<'a> {
    pub fn new(model: &'a mut Model, bytes: &'a [u8]) -> Option<Self> {
        Some(Self {
            model,
            bytes,
            state: u32::from_be_bytes(*bytes.first_chunk()?),
            front: 4,
            back: bytes.len() as isize,
            held: 0,
            count: 0,
        })
    }

    /// Whether the object held exactly what was read.
    pub fn finished(&self) -> bool {
        let unread = (self.count / 8) as isize;
        let padding = self.held & ((1 << (self.count % 8)) - 1);
        self.state == REST && self.front as isize == self.back + unread && padding == 0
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
        // A damaged object can leave the state anywhere; it may not overflow.
        let state = share
            .wrapping_mul(self.state >> PROBABILITY_BITS)
            .wrapping_add(self.state & MASK)
            .wrapping_sub(start);
        let word = self.bytes.get(self.front..self.front + 2);
        let word = word.map_or(0, |word| u32::from(word[0]) << 8 | u32::from(word[1]));
        // Whether a word is due is close to random, so both outcomes are computed.
        let due = state < REST;
        self.state = select_unpredictable(due, state << 16 | word, state);
        self.front += 2 * usize::from(due);
        self.model.adapt(context, symbol);
        symbol
    }

    #[inline(always)]
    fn raw(&mut self, _: u32, count: u32) -> u32 {
        let value = self.held as u32 & ((1 << count) - 1);
        self.held >>= count;
        self.count -= count;
        value
    }

    #[inline(always)]
    fn refill(&mut self) {
        let from = self.back - 8;
        let whole = usize::try_from(from).ok();
        if let Some(bytes) = whole.and_then(|from| self.bytes[from..].first_chunk::<8>()) {
            let taken = (63 - self.count) / 8;
            // Bits past the ones counted are there again, unchanged, for the next refill.
            self.held |= u64::from_be_bytes(*bytes) << self.count;
            self.count += taken * 8;
            self.back -= taken as isize;
        } else {
            while self.count < 56 {
                self.back -= 1;
                let byte = usize::try_from(self.back).map_or(0, |at| self.bytes[at]);
                self.held |= u64::from(byte) << self.count;
                self.count += 8;
            }
        }
    }
}
