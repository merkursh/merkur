//! The three ways a walk is taken: written, read, and only followed.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "a price in 1/256 bits, positive and small"
)]

use super::frame::MzRowCost;
use super::predict::{Io, PROB_BITS};
use super::shade::Table;

const RANS_L: u32 = 1 << 23;

/// The sender's: each decision's range, for the pass that codes them last to first.
pub(super) struct Write<'a> {
    pub(super) ranges: &'a mut Vec<u32>,
    /// For the row above the cursor's, and the cursor's: see [`Io::since`].
    pub(super) since: (u16, u16),
}

impl Io for Write<'_> {
    const READS: bool = false;
    fn since(&self, cursors: bool) -> u16 {
        if cursors { self.since.1 } else { self.since.0 }
    }
    #[inline(always)]
    fn bit(&mut self, p: u32, value: bool) -> bool {
        self.ranges.push(if value {
            p << 16
        } else {
            p | ((1 << PROB_BITS) - p) << 16
        });
        value
    }
    #[inline(always)]
    fn flat(&mut self, bits: u32, value: u32) -> u32 {
        if bits != 0 {
            self.ranges
                .push(value << (PROB_BITS - bits) | 1 << (PROB_BITS - bits + 16));
        }
        value
    }
    #[inline(always)]
    fn symbol(&mut self, table: &Table, value: usize) -> usize {
        let (start, end) = place(table, value);
        self.ranges.push(start | (end - start) << 16);
        value
    }
}

/// The symbol `slot` is in: every start up to it is one more passed, the first always.
#[inline(always)]
fn symbol_at(table: &Table, slot: i16) -> usize {
    let mut starts = *table;
    starts[0] = 0;
    let passed: i16 = starts.iter().map(|&start| i16::from(start <= slot)).sum();
    passed as usize - 1
}

/// Where symbol `value` starts and ends. The first word of a table is its count.
#[inline(always)]
fn place(table: &Table, value: usize) -> (u32, u32) {
    let start = if value == 0 {
        0
    } else {
        table
            .get(value)
            .map_or(0, |&start| u32::from(start.cast_unsigned()))
    };
    (
        start,
        table
            .get(value + 1)
            .map_or(1 << PROB_BITS, |&end| u32::from(end.cast_unsigned())),
    )
}

/// Neither: what was sent is told to the model.
pub(super) struct Follow;

impl Io for Follow {
    const READS: bool = false;
    const FOLLOWS: bool = true;
    #[inline(always)]
    fn bit(&mut self, _: u32, value: bool) -> bool {
        value
    }
    #[inline(always)]
    fn flat(&mut self, _: u32, value: u32) -> u32 {
        value
    }
    #[inline(always)]
    fn symbol(&mut self, _: &Table, value: usize) -> usize {
        value
    }
}

/// The receiver's. A stream that ends early reads as zeros; `finished` says whether it did.
pub(super) struct Read<'a> {
    state: u32,
    bytes: &'a [u8],
}

impl<'a> Read<'a> {
    pub(super) fn new(bytes: &'a [u8]) -> Option<Self> {
        let (state, bytes) = bytes.split_first_chunk::<4>()?;
        Some(Self {
            state: u32::from_be_bytes(*state),
            bytes,
        })
    }

    pub(super) fn finished(&self) -> bool {
        self.state == 0 && self.bytes.is_empty()
    }

    #[inline(always)]
    fn refill(&mut self) {
        while self.state < RANS_L {
            let Some((&byte, rest)) = self.bytes.split_first() else {
                break;
            };
            self.state = self.state << 8 | u32::from(byte);
            self.bytes = rest;
        }
    }
}

impl Io for Read<'_> {
    const READS: bool = true;
    #[inline(always)]
    fn bit(&mut self, p: u32, _: bool) -> bool {
        const MASK: u32 = (1 << PROB_BITS) - 1;
        let slot = self.state & MASK;
        let high = self.state >> PROB_BITS;
        let value = slot < p;
        self.state = if value {
            p * high + slot
        } else {
            (MASK + 1 - p) * high + slot - p
        };
        self.refill();
        value
    }
    #[inline(always)]
    fn flat(&mut self, bits: u32, _: u32) -> u32 {
        let slot = self.state & ((1 << PROB_BITS) - 1);
        let value = slot >> (PROB_BITS - bits);
        let within = slot & ((1 << (PROB_BITS - bits)) - 1);
        self.state = ((self.state >> PROB_BITS) << (PROB_BITS - bits)) + within;
        self.refill();
        value
    }
    #[inline(always)]
    fn symbol(&mut self, table: &Table, _: usize) -> usize {
        let slot = self.state & ((1 << PROB_BITS) - 1);
        let value = symbol_at(table, slot as i16);
        let (start, end) = place(table, value);
        self.state = (end - start) * (self.state >> PROB_BITS) + slot - start;
        self.refill();
        value
    }
}

/// How many bytes follow the state of the longest stream that differs from that of `ranges` only
/// in what even bits hold: a higher place never makes one shorter.
pub(super) fn longest(ranges: &[u32]) -> usize {
    const EVEN: u32 = 1 << (PROB_BITS - 1);
    let (mut state, mut bytes) = (0u32, 0);
    for &range in ranges.iter().rev() {
        let freq = range >> 16;
        let start = if freq == EVEN { EVEN } else { range & 0xffff };
        while state >= freq << (31 - PROB_BITS) {
            state >>= 8;
            bytes += 1;
        }
        state = ((state / freq) << PROB_BITS) + state % freq + start;
    }
    bytes
}

/// Code `ranges` onto `out`: the state, then its bytes. Each row's share, whose ranges end at
/// `ends`, goes into `costs`.
pub(super) fn code(
    ranges: &[u32],
    ends: &[u32],
    costs: &mut [MzRowCost],
    scratch: &mut Vec<u8>,
    out: &mut Vec<u8>,
) {
    scratch.clear();
    let mut state = 0u32;
    let mut held = 0;
    for (at, cost) in costs.iter_mut().enumerate().rev() {
        let from = at
            .checked_sub(1)
            .and_then(|before| ends.get(before))
            .map_or(0, |&end| end as usize);
        let to = ends.get(at).map_or(0, |&end| end as usize);
        for &range in ranges.get(from..to).unwrap_or(&[]).iter().rev() {
            let (start, freq) = (range & 0xffff, range >> 16);
            let limit = freq << (31 - PROB_BITS);
            while state >= limit {
                scratch.push(state.to_le_bytes()[0]);
                state >>= 8;
            }
            state = ((state / freq) << PROB_BITS) + state % freq + start;
        }
        let bits = ((scratch.len() as f64 * 8.0 + f64::from(state.max(1)).log2()) * 256.0) as u64;
        cost.bits = bits - held;
        held = bits;
    }
    out.extend_from_slice(&state.to_be_bytes());
    out.extend(scratch.iter().rev());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_slot_is_in_the_symbol_that_covers_it() {
        let table: Table = [
            63, 9, 80, 90, 700, 2040, 2080, 9000, 9040, 16_384, 16_500, 20_000, 28_000, 30_001,
            32_000, 32_728,
        ];
        for slot in 0..1u32 << PROB_BITS {
            let (start, end) = place(&table, symbol_at(&table, slot as i16));
            assert!((start..end).contains(&slot), "{slot}: {start}..{end}");
        }
    }
}
