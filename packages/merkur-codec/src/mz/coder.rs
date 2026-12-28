//! The three ways a walk is taken: written, read, and only followed.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "a price in 1/256 bits, positive and small"
)]

use super::frame::MzRowCost;
use super::predict::{Io, PROB_BITS};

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
}

/// Neither: what was sent is told to the model.
pub(super) struct Follow;

impl Io for Follow {
    const READS: bool = false;
    #[inline(always)]
    fn bit(&mut self, _: u32, value: bool) -> bool {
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
        while self.state < RANS_L {
            let Some((&byte, rest)) = self.bytes.split_first() else {
                break;
            };
            self.state = self.state << 8 | u32::from(byte);
            self.bytes = rest;
        }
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
