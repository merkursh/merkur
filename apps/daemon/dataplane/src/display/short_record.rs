//! EXPERIMENT (experiments/small-updates): a short outer form of a sealed
//! display datagram, `[channel:1][counter:5][ciphertext]`.
//!
//! It is framing outside the record layer. The sealed record, its 40-bit
//! counter as nonce, its 16-byte tag and its replay window are untouched: this
//! drops counter bytes the receiver can restore exactly, and the restored
//! record is opened as any other.
//!
//! ```text
//! short  1:1 | channel:3 | counter:12              2 bytes
//! long   channel:8 | counter:40                    6 bytes, today's
//! ```
//!
//! Let `H` be the highest counter the receiver opened, -1 before any. The
//! record layer's window accepts nothing below `B = max(0, H - 1023)`, so a
//! short counter is read as the one value of `B..B + 4096` with its low bits.
//! It is the sender's counter `c` exactly when `B <= c < B + 4096`.
//! `c >= B` is what the window requires already. The sender uses the short form
//! only when `c - A <= 3072`, `A` being the highest counter it has proof the
//! receiver opened (`c < 3072` with none). `H` only grows and has reached `A`,
//! so `c <= H + 3072 < B + 4096`. Nothing in it depends on which carrier a
//! datagram took or in what order it came. A datagram below `B` is restored to
//! a counter it was not sealed under and fails its tag: refused, as today.

/// Bytes the short form saves.
pub(crate) const SAVED: usize = 4;
const LONG_PREFIX: usize = 6;
const SPAN: u64 = 1 << 12;
const WINDOW: u64 = 1024;
/// How far past the proven counter the short form reaches.
pub(crate) const AHEAD: u64 = SPAN - WINDOW;

/// The counter of a sealed `[channel][counter:5][ciphertext]` record.
pub(crate) fn counter_of(record: &[u8]) -> Option<u64> {
    let &[_, c4, c3, c2, c1, c0] = record.first_chunk::<LONG_PREFIX>()?;
    Some(u64::from_be_bytes([0, 0, 0, c4, c3, c2, c1, c0]))
}

/// Whether counter `c` may travel short, `proven` being the highest counter
/// the peer proved it opened.
pub(crate) fn fits(c: u64, proven: Option<u64>) -> bool {
    proven.map_or(c < AHEAD, |proven| c.saturating_sub(proven) <= AHEAD)
}

/// The high four bits a short record of `channel` begins with.
pub(crate) const fn first_byte(channel: u8) -> u8 {
    0x80 | channel << 4
}

/// Shorten `record` in place: where its short form begins.
pub(crate) fn shorten(record: &mut [u8]) -> Option<usize> {
    let c = counter_of(record)?;
    let channel = record[0];
    if channel >= 8 {
        return None;
    }
    #[expect(clippy::cast_possible_truncation, reason = "masked to four and eight bits")]
    {
        record[SAVED] = 0x80 | channel << 4 | (c >> 8 & 0x0f) as u8;
        record[SAVED + 1] = (c & 0xff) as u8;
    }
    Some(SAVED)
}

/// The receiver's half: the highest counter opened on the lane.
#[derive(Default)]
pub(crate) struct Restorer {
    highest: Option<u64>,
}

impl Restorer {
    /// The sealed record `wire` stands for, into `out` (cleared).
    pub(crate) fn restore(&self, wire: &[u8], out: &mut Vec<u8>) -> Option<u64> {
        out.clear();
        let first = *wire.first()?;
        if first & 0x80 == 0 {
            out.extend_from_slice(wire);
            return counter_of(wire);
        }
        let low = u64::from(first & 0x0f) << 8 | u64::from(*wire.get(1)?);
        let base = self.highest.map_or(0, |highest| highest.saturating_sub(WINDOW - 1));
        let c = base + (low.wrapping_sub(base) & (SPAN - 1));
        out.push(first >> 4 & 7);
        out.extend_from_slice(&c.to_be_bytes()[3..]);
        out.extend_from_slice(&wire[2..]);
        Some(c)
    }

    /// The record layer opened counter `c`: only then may the window move.
    pub(crate) fn opened(&mut self, c: u64) {
        self.highest = Some(self.highest.map_or(c, |highest| highest.max(c)));
    }

    /// A new Noise session: its counters start over.
    pub(crate) fn begin_session(&mut self) {
        self.highest = None;
    }
}
